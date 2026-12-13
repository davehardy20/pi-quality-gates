import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLinterPipeline } from "../dist/linter/pipeline.js";
import { DEFAULT_CONFIG } from "../dist/linter/config-loader.js";
import { ruffEnvironment } from "../dist/linter/adapters/ruff-command.js";
import { isNativeExecutable } from "../dist/linter/adapters/biome-command.js";
import { nativeExecution } from "../dist/shared/native-execution.js";
import { runOwnedCommand } from "../dist/linter/owned-command.js";
import { recoverLinterReportSidecar, writeLinterReportSidecar } from "../dist/linter/report-hygiene.js";

const command = realpathSync(process.argv[2]);
const root = realpathSync(mkdtempSync(join(tmpdir(), "qg-real-ruff-")));
const home = join(root,"home"), project = join(root,"project"), host = join(root,"host");
const oldHome = process.env.HOME, oldPath = process.env.PATH;
try {
  for(const directory of [join(home,".pi"),join(project,".git"),join(project,".pi"),host]) mkdirSync(directory,{recursive:true});
  // Qualify actual identity using the production execution boundary BEFORE registering it.
  assert.equal(await isNativeExecutable(command),true);
  const probe = await runOwnedCommand({...nativeExecution(command,["--version"]),cwd:project,env:ruffEnvironment(),timeoutMs:5000});
  assert.equal(probe.exitCode,0,probe.output); assert.equal(probe.output.trim(),"ruff 0.17.7");
  process.env.HOME=home; process.env.PATH=host;
  const registryPath=join(home,".pi/host-tools.json");
  const register = (baselineVersion="0.17.7") => writeFileSync(registryPath,JSON.stringify({schemaVersion:1,tools:{ruff:{sharedCommand:command,baselineVersion}}}),{mode:0o600});
  register();
  const py=join(project,"one.py"), pyi=join(project,"two.pyi");
  writeFileSync(py,"import os\n"); writeFileSync(pyi,"import os\n");
  writeFileSync(join(project,"ruff.toml"),'[lint]\nselect=["F401"]\n');
  const pipeline=createLinterPipeline({cwd:project});
  const findings=await pipeline.runChecks([py]);
  assert.equal(findings.kind,"findings",findings.report);assert.match(findings.report,/F401/);
  assert.deepEqual(findings.toolExecutions.map(({tool,source,executable,version,baselineDrift})=>({tool,source,executable,version,baselineDrift})),[{tool:"ruff",source:"shared",executable:command,version:"0.17.7",baselineDrift:false}]);
  assert.equal(readFileSync(py,"utf8"),"import os\n");assert.equal(existsSync(join(project,".ruff_cache")),true); // QG preserves ordinary project cache policy.
  assert.deepEqual(pipeline.summarize(findings,1).details.toolExecutions,findings.toolExecutions);
  const sidecar=await writeLinterReportSidecar({report:findings.report,sidecarDir:join(root,"reports"),sessionId:"native-smoke"});
  assert.equal(sidecar.ok,true);
  const recovered=await recoverLinterReportSidecar({recordPath:sidecar.metadata.path,mode:"full",allowFullWithoutAck:true});
  assert.match(recovered.content,/"tool":"ruff"/);assert.match(recovered.content,/0\.17\.7/);
  writeFileSync(py,"value = 1\n"); const clean=await pipeline.runChecks([py]);assert.equal(clean.kind,"clean",clean.report);
  register("0.0.1");const drift=await pipeline.runChecks([py]);assert.equal(drift.toolExecutions[0].baselineDrift,true);register();
  writeFileSync(join(project,"ruff.toml"),'required-version="==0.0.1"\n');
  const wrong=await pipeline.runChecks([py]);assert.equal(wrong.kind,"tool-error",wrong.report);assert.match(wrong.report,/required version|does not match/i);
  writeFileSync(join(project,"ruff.toml"),'[lint]\nselect=["F401"]\n');
  // Identical command/args, different provenance: BOTH adapter/file-order cases.
  writeFileSync(py,"import os\n");
  const marker=join(root,"custom-calls"), custom=join(host,"ruff");
  writeFileSync(custom,`#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)},JSON.stringify(process.argv.slice(2))+'\\n');\n`);chmodSync(custom,0o755);
  for(const explicit of [".py",".pyi"]) {
    writeFileSync(join(project,".pi/linter.config.json"),JSON.stringify({linters:{[explicit]:DEFAULT_CONFIG.linters[explicit]}}));
    const result=await pipeline.runChecks([py,pyi]); assert.equal(result.kind,"findings",result.report);
    assert.equal(result.toolExecutions.length,1);assert.equal(result.toolExecutions[0].source,"shared");
  }
  const calls=readFileSync(marker,"utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls.map(args=>args.at(-1)),[py,pyi]);assert.equal(calls.some(args=>args.includes("--version")),false);
  assert.equal(readFileSync(py,"utf8"),"import os\n");assert.equal(readFileSync(pyi,"utf8"),"import os\n");
  console.log("Qualified Ruff 0.17.7: managed findings/clean/errors, project version policy, drift, persisted evidence and both custom/default routes passed.");
} finally {
  if(oldHome===undefined)delete process.env.HOME;else process.env.HOME=oldHome;
  if(oldPath===undefined)delete process.env.PATH;else process.env.PATH=oldPath;
  rmSync(root,{recursive:true,force:true});
}
