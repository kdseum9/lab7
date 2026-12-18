'use strict';
// Run from repository root with Node 20+ and JDK 17+. No key needed.
const assert=require('node:assert/strict');
const fs=require('fs');
const {inspectDiff,scanJava,reviewHybrid}=require('../review.js');

function unit(name,source,lines) {
  const file='src/main/java/example/'+name+'.java';
  const src={file,name,source,wholeFileInDiff:true};
  const text=source.trimEnd().split('\n');
  const diff=['diff --git a/'+file+' b/'+file,'--- /dev/null','+++ b/'+file,'@@ -0,0 +1,'+text.length+' @@',...text.map(x=>'+'+x)].join('\n');
  return {src,diff,lines};
}
const samples=[
  unit('AccountStore',`class AccountStore {
    boolean erase(long key) {
      String query="DELETE FROM records WHERE id = ?";
      try(Connection link = getConnection(); PreparedStatement ps=link.prepareStatement(query)) {
        ps.setLong(1,key); return ps.executeUpdate()>0;
      }
    }
    void lookup(String term) {
      Connection link=getConnection();
      Statement cursor=link.createStatement();
      cursor.executeQuery("SELECT label FROM records WHERE label = '" + term + "'");
    }
  }`),
  unit('DoWork',`class DoWork {
    void run(Request form) {
      String sender=form.getUserId();
      String value=form.getPassword();
      logger.debug("payload {}",value);
      accountStore.erase(42);
      cache.remove(42);
    }
    String serviceToken="abcdXYZ01234-567";
  }`),
  unit('ActionRouter',`class ActionRouter {
    void route(Request r) {
      if ("summary".equals(r.getCommandName())) {
        long size=rows.stream().filter(x -> x != null).count();
      }
    }
  }`),
  unit('Clean',`class Clean {
    String apiKey="placeholder_123456789";
    void run(Request form) {
      String sender=form.getUserId();
      String value=form.getPassword();
      logger.debug("Starting operation");
      if (!allowed(form)) return;
      if(accountStore.erase(42)) cache.remove(42);
    }
    void lookup(String term) {
      try(Connection link=getConnection(); PreparedStatement ps=link.prepareStatement("SELECT id FROM a WHERE label=?")) {
        ps.setString(1,term); ps.executeQuery();
      }
    }
    // logger.info("{}",value);
    void sort(String order) {
      String column = order.equals("title") ? "title" : "date";
      try(Connection c=getConnection(); Statement st=c.createStatement()) {
        st.executeQuery("SELECT * FROM a ORDER BY "+column);
      }
    }
  }`),
  unit('CleanRouter',`class CleanRouter {
    void dispatch(Request r) {
      if ("summary".equals(r.getCommandName())) summary.execute(r);
    }
  }`),
  unit('Context',`class Context {
    String apiKey="contextKey13579";
    int added=0;
  }`,[3])
];
const inspected=inspectDiff(samples.map(s=>s.diff).join('\n'));
for(const s of samples)if(s.lines)inspected.files.set(s.src.file,new Set(s.lines));
const sources=samples.map(s=>s.src);
const got=scanJava(sources,inspected);
const ids=got.comments.map(c=>[c.file.split('/').pop(),c.line,c.rule].join(':')).sort();
assert.deepEqual(ids,[
  'AccountStore.java:9:4.2.4','AccountStore.java:11:4.1.1','DoWork.java:3:4.1.2',
  'DoWork.java:5:4.1.4','DoWork.java:6:4.2.2','DoWork.java:9:4.1.4','ActionRouter.java:3:4.5.6'
].sort());
assert(!JSON.stringify(got).includes('abcdXYZ'));
console.log('PASS: 7 checks with other names, no comments on controls or unchanged lines.');
const rules=fs.readFileSync('.github/review-instructions.md','utf8');
const candidate={...got.comments[0],file:sources[1].file,line:2,rule:'4.3.1',message:'test',reason:'test'};
const wrong={...candidate,line:900};
let pass=0;
async function mock(prompt,diff,context){
  assert(!prompt.includes('ground_truth_ids'));
  pass++;
  return JSON.stringify({comments:pass===1?[got.comments[0],candidate,wrong]:[candidate,{...candidate,line:4}]});
}
reviewHybrid(rules,inspected,sources,mock).then(result=>{
  assert.equal(pass,2);assert.equal(result.staticCount,7);assert.equal(result.aiAccepted,1);
  assert.equal(result.comments.length,8);assert.equal(result.skipped,1);
  console.log('PASS: mocked AI integration, no unsolicited line from verifier.');
}).catch(e=>{console.error(e);process.exitCode=1;});
