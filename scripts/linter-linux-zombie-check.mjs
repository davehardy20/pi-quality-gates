// Controlled Linux subreaper contract. No model, network, or project command.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

assert.equal(process.platform, "linux");
const source = fileURLToPath(new URL("../src/", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "qg-zombie-contract-"));
try {
	writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
	for (const name of ["linter/owned-command", "shared/linux-process-group"]) {
		mkdirSync(join(root, name.split("/")[0]), { recursive: true });
		const text = readFileSync(join(source, `${name}.ts`), "utf8");
		writeFileSync(
			join(root, `${name}.js`),
			ts.transpileModule(text, {
				compilerOptions: {
					target: ts.ScriptTarget.ES2022,
					module: ts.ModuleKind.ESNext,
				},
			}).outputText,
		);
	}
	const pidFile = join(root, "pids.json");
	const command = `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({group:process.pid,descendant:child.pid}));child.unref();`;
	writeFileSync(
		join(root, "host.mjs"),
		`
import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {runOwnedCommand} from './linter/owned-command.js';
const result=await runOwnedCommand({command:process.execPath,args:['-e',${JSON.stringify(command)}],timeoutMs:2000});
const ids=JSON.parse(readFileSync(${JSON.stringify(pidFile)},'utf8'));const stat=readFileSync('/proc/'+ids.descendant+'/stat','utf8');const state=stat.slice(stat.lastIndexOf(') ')+2)[0];
assert.equal(result.exitCode,0);assert.equal(state,'Z');process.kill(-ids.group,0);
console.log(JSON.stringify({status:'PASS',descendantState:state,zombieGroupExists:true,childCloseConfirmed:true,node:process.version}));`,
	);
	const launcher = join(root, "subreaper.py");
	writeFileSync(
		launcher,
		`import ctypes,json,os,signal,subprocess,sys
if ctypes.CDLL(None).prctl(36,1,0,0,0)!=0: raise RuntimeError('subreaper unavailable')
p=subprocess.Popen([sys.argv[1],sys.argv[2]],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
code=1
try:
 try: out,err=p.communicate(timeout=7)
 except subprocess.TimeoutExpired:
  p.kill();out,err=p.communicate();err='owned runner did not settle zombie-only group';code=42
 else: code=p.returncode
finally:
 try:
  ids=json.load(open(sys.argv[3]));os.killpg(ids['group'],signal.SIGKILL)
 except (FileNotFoundError,ProcessLookupError): pass
 if p.poll() is None:p.kill();p.wait()
 while True:
  try: os.waitpid(-1,0)
  except ChildProcessError: break
sys.stdout.write(out);sys.stderr.write(err[:4096]);sys.exit(code)
`,
	);
	const result = spawnSync(
		"python3",
		[launcher, process.execPath, join(root, "host.mjs"), pidFile],
		{
			encoding: "utf8",
			timeout: 12000,
			maxBuffer: 16384,
			env: {
				PATH: process.env.PATH,
				HOME: root,
				TMPDIR: root,
				LANG: "C.UTF-8",
			},
		},
	);
	assert.equal(
		result.status,
		0,
		`Linux zombie contract failed: ${result.error?.message ?? result.stderr}`,
	);
	const record = JSON.parse(result.stdout);
	assert.equal(record.status, "PASS");
	assert.equal(record.descendantState, "Z");
	assert.equal(record.zombieGroupExists, true);
	console.log(JSON.stringify(record));
} finally {
	rmSync(root, { recursive: true, force: true });
}
