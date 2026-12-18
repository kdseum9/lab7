// Java 17+, standard JDK only. Parse untrusted source in memory. Never compile or run it.
import java.io.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.regex.Pattern;
import javax.tools.*;
import com.sun.source.tree.*;
import com.sun.source.util.*;

class JavaChecks {
    // The scanner receives only Java sources and the changed line sets on stdin.
    // These are syntax heuristics. They do not prove reachability or type resolution.
    record Source(String encodedPath, Set<Long> added) {}
    record Method(String owner, MethodTree method) {}
    static final Map<CompilationUnitTree, Source> sources = new LinkedHashMap<>();
    static final List<Method> methods = new ArrayList<>();
    static final Set<String> seen = new HashSet<>();
    static final Pattern secret = Pattern.compile("(?i).*(?:password|passwd|secret|token|api_?key|private_?key)$");
    static final Pattern placeholder = Pattern.compile("(?i).*(?:example|test|sample|demo|dummy|placeholder|fake|changeme|your[_-]|\\$\\{|^<).*");
    static Trees trees;
    static String name(MethodInvocationTree m) {
        return m.getMethodSelect() instanceof MemberSelectTree s ? s.getIdentifier().toString() : m.getMethodSelect().toString();
    }
    static String receiver(MethodInvocationTree m) {
        return m.getMethodSelect() instanceof MemberSelectTree s ? s.getExpression().toString() : "";
    }
    static String simple(String type) { return type.substring(type.lastIndexOf('.') + 1); }
    static List<MethodInvocationTree> calls(Tree tree) {
        var list = new ArrayList<MethodInvocationTree>();
        new TreeScanner<Void,Void>() {
            public Void visitMethodInvocation(MethodInvocationTree m, Void p) {
                list.add(m); return super.visitMethodInvocation(m,p);
            }
            public Void visitClass(ClassTree t, Void p) { return null; }
        }.scan(tree,null);
        return list;
    }
    static String decoded(String s) { return new String(Base64.getDecoder().decode(s), StandardCharsets.UTF_8); }
    public static void main(String[] args) throws Exception {
        var compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) throw new IOException("JDK required");
        var input = new BufferedReader(new InputStreamReader(System.in,StandardCharsets.UTF_8));
        String line;
        int n = 0;
        var files = new ArrayList<JavaFileObject>();
        var indexed = new HashMap<String,Source>();
        while ((line = input.readLine()) != null) {
            var fields = line.split("\\t",-1);
            String text = decoded(fields[2]);
            var added = new HashSet<Long>();
            for (String v:fields[1].split(",")) if (!v.isEmpty()) added.add(Long.parseLong(v));
            var uri = URI.create("string:///Unit"+(n++)+".java");
            indexed.put(uri.toString(),new Source(fields[0],added));
            files.add(new SimpleJavaFileObject(uri, JavaFileObject.Kind.SOURCE) {
                public CharSequence getCharContent(boolean ignore) { return text; }
            });
        }
        if (files.isEmpty()) return;
        var diagnostics = new DiagnosticCollector<JavaFileObject>();
        var task = (JavacTask) compiler.getTask(null,null,diagnostics,List.of("-proc:none","-source","17"),null,files);
        trees = Trees.instance(task);
        for (var unit:task.parse()) {
            var src = indexed.get(unit.getSourceFile().toUri().toString());
            boolean invalid = diagnostics.getDiagnostics().stream().anyMatch(d -> d.getKind()==Diagnostic.Kind.ERROR &&
                d.getSource()!=null && d.getSource().toUri().equals(unit.getSourceFile().toUri()));
            if (invalid) {
                System.err.println("AST: пропущен файл с синтаксической ошибкой "+decoded(src.encodedPath()));
                continue;
            }
            sources.put(unit,src);
            for (Tree top:unit.getTypeDecls()) if (top instanceof ClassTree cls)
                for (Tree member:cls.getMembers()) if (member instanceof MethodTree m && m.getBody()!=null)
                    methods.add(new Method(cls.getSimpleName().toString(),m));
        }
        for (var entry:sources.entrySet()) if (!entry.getValue().added().isEmpty())
            new Scan(entry.getKey(),entry.getValue()).scan(entry.getKey(),null);
    }
    static class Scan extends TreePathScanner<Void,Void> {
        final CompilationUnitTree unit;
        final Source source;
        Scan(CompilationUnitTree u,Source s) {unit=u; source=s;}
        void emit(Tree t,String id,String kind) {
            long pos = trees.getSourcePositions().getStartPosition(unit,t);
            if (pos<0) return;
            long line=unit.getLineMap().getLineNumber(pos);
            if (!source.added().contains(line)) return;
            String record=source.encodedPath()+"\t"+line+"\t"+id+"\t"+kind;
            if (seen.add(record)) System.out.println(record);
        }
        public Void visitVariable(VariableTree v,Void p) {
            if (v.getInitializer() instanceof LiteralTree lit && lit.getValue() instanceof String value &&
                secret.matcher(v.getName()).matches() && value.length()>=12 &&
                !placeholder.matcher(value).matches() && value.chars().distinct().count()>=6)
                emit(v,"4.1.4","credential");
            return super.visitVariable(v,p);
        }
        public Void visitMethod(MethodTree m,Void p) {
            if (m.getBody()==null) return null;
            var body = m.getBody();
            var invocations=calls(body);
            var params=new HashSet<String>();
            var sensitive=new HashSet<String>();
            var locals=new HashMap<String,String>();
            var localJdbc=new HashSet<String>();
            var reassigned=new HashSet<String>();
            new TreeScanner<Void,Void>() {
                public Void visitAssignment(AssignmentTree a,Void v) {
                    reassigned.add(a.getVariable().toString());
                    return super.visitAssignment(a,v);
                }
            }.scan(body,null);
            for (var a:m.getParameters()) {
                if (a.getType().toString().endsWith("String")) params.add(a.getName().toString());
                if (secret.matcher(a.getName()).matches()) sensitive.add(a.getName().toString());
            }
            boolean leakReported=false;
            for (var statement:body.getStatements()) if (statement instanceof VariableTree v) {
                String var=v.getName().toString();
                if (v.getType()!=null) locals.put(var,simple(v.getType().toString()));
                if (v.getInitializer() instanceof MethodInvocationTree init) {
                    if (name(init).matches("(?i)(?:get|read)(?:password|passwd|secret|token|api_?key)")) sensitive.add(var);
                    if (name(init).matches("createStatement|prepareStatement|prepareCall")) localJdbc.add(var);
                    if (!leakReported && v.getType()!=null && simple(v.getType().toString()).equals("Connection") &&
                        name(init).matches("(?i)(?:create|get|open|new|acquire)Connection|connect") &&
                        invocations.stream().anyMatch(c->receiver(c).equals(var) && name(c).matches("createStatement|prepareStatement|prepareCall")) &&
                        invocations.stream().noneMatch(c->name(c).equals("close") || c.getArguments().stream().anyMatch(a->a.toString().equals(var))) &&
                        !body.toString().contains("return "+var+";") && !body.toString().matches("(?s).*try\\s*\\(\\s*"+Pattern.quote(var)+"[; )].*")) {
                        emit(v,"4.2.4","jdbc"); leakReported=true;
                    }
                }
            }
            for (var c:invocations) {
                String call=name(c), obj=receiver(c);
                if (obj.matches("(?i)(?:this\\.)?(?:log|logger|system\\.(?:out|err))") &&
                    call.matches("trace|debug|info|warn|error|print|println|printf|log")) {
                    for (var arg:c.getArguments()) if (sensitive.contains(arg.toString()) ||
                        (arg instanceof MethodInvocationTree a && name(a).matches("(?i)get(?:password|passwd|token|secret)")))
                            emit(c,"4.1.4","log");
                }
                if (call.matches("execute(?:Query|Update|LargeUpdate)?|prepareStatement") && !c.getArguments().isEmpty() &&
                    (localJdbc.contains(obj) || Set.of("Statement","Connection").contains(locals.getOrDefault(obj,""))) &&
                    c.getArguments().get(0) instanceof BinaryTree expr && expr.getKind()==Tree.Kind.PLUS) {
                    var parts=new ArrayList<ExpressionTree>(); flatten(expr,parts);
                    if (parts.stream().anyMatch(a->a instanceof LiteralTree lit && lit.getValue() instanceof String s &&
                         s.matches("(?is).*\\b(?:select|update|delete|insert)\\b.*")) &&
                        parts.stream().anyMatch(a->a instanceof IdentifierTree && params.contains(a.toString()) &&
                         !reassigned.contains(a.toString())) &&
                        !body.toString().matches("(?s).*\\b(?:if|switch)\\s*\\(.*"))
                        emit(expr,"4.1.1","sql");
                }
            }
            return super.visitMethod(m,p);
        }
        void flatten(ExpressionTree e,List<ExpressionTree> out) {
            if (e instanceof BinaryTree b && b.getKind()==Tree.Kind.PLUS) {
                flatten(b.getLeftOperand(),out);flatten(b.getRightOperand(),out);
            } else out.add(e);
        }
        public Void visitIf(IfTree t,Void p) {
            ClassTree cls=null;
            for (TreePath path=getCurrentPath();path!=null;path=path.getParentPath())
                if (path.getLeaf() instanceof ClassTree c) {cls=c;break;}
            if (cls!=null && cls.getSimpleName().toString().matches("(?i).*(?:Server|Client|Handler|Dispatcher|Router|Controller)") &&
                cls.getExtendsClause()==null && calls(t.getCondition()).stream().anyMatch(c->name(c).matches("getCommand(?:Name)?|commandName")) &&
                calls(t.getCondition()).stream().anyMatch(c->name(c).matches("equals|equalsIgnoreCase")) &&
                calls(t.getThenStatement()).stream().anyMatch(c->name(c).equals("filter")) &&
                calls(t.getThenStatement()).stream().anyMatch(c->name(c).matches("count|sum|average|reduce|collect")))
                emit(t,"4.5.6","dispatch");
            return super.visitIf(t,p);
        }
        public Void visitExpressionStatement(ExpressionStatementTree statement,Void p) {
            if (!(statement.getExpression() instanceof MethodInvocationTree call)) return super.visitExpressionStatement(statement,p);
            String object=simple(receiver(call));
            var defs=methods.stream().filter(d->d.owner().equalsIgnoreCase(object) &&
                d.method().getName().contentEquals(name(call)) && d.method().getParameters().size()==call.getArguments().size()).toList();
            if (defs.size()!=1) return super.visitExpressionStatement(statement,p);
            var def=defs.get(0).method();
            var dcalls=calls(def.getBody());
            boolean writes=dcalls.stream().anyMatch(c->name(c).matches("executeUpdate|executeLargeUpdate"));
            if (!writes) return super.visitExpressionStatement(statement,p);
            MethodTree parent=null;
            for (var path=getCurrentPath();path!=null;path=path.getParentPath())
                if (path.getLeaf() instanceof MethodTree mt){parent=mt;break;}
            if (parent==null) return null;
            String body=parent.getBody().toString();
            if (def.getReturnType()!=null && def.getReturnType().toString().matches("boolean|Boolean") &&
                def.getBody().toString().matches("(?s).*return .*execute(?:Large)?Update\\(.*[>=].*") &&
                getCurrentPath().getParentPath().getLeaf() instanceof BlockTree block) {
                int i=block.getStatements().indexOf(statement);
                if (i>=0 && block.getStatements().stream().skip(i+1).anyMatch(s->calls(s).stream().anyMatch(c->
                    name(c).matches("(?i)(?:add|remove|delete|update|clear|put|insert|replace).*") &&
                    !receiver(c).equals(receiver(call))))) emit(call,"4.2.2","write");
            }
            if (def.getParameters().size()==1 && def.getBody().toString().matches("(?is).*delete\\s+from\\s+[\\w.]+\\s+where\\s+(?:\\w+\\.)?(?:\\w+_)?id\\s*=\\s*\\?\\s*\".*") &&
                !body.matches("(?s).*\\b(?:if|switch|assert)\\s*\\(.*") &&
                !body.matches("(?is).*(?:check|require|verify|ensure|assert|validate|authorize)\\w*\\(.*") &&
                !def.getBody().toString().matches("(?is).*(?:owner|user|authoriz|permission|session).*"))
                for(var s:parent.getBody().getStatements()) if (s instanceof VariableTree v &&
                    v.getInitializer() instanceof MethodInvocationTree read && name(read).matches("getOwnerId|getOwner|getUserId") &&
                    parent.getParameters().stream().anyMatch(a->a.getName().contentEquals(receiver(read)) && a.getType().toString().endsWith("Request")))
                    emit(v,"4.1.2","owner");
            return super.visitExpressionStatement(statement,p);
        }
    }
}
