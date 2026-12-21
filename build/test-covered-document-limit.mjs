// Exercise the production parser and bounded walker with synthetic providers.
// Compile a separate test entry point. Never start worker Main or access UIA.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { workerReferences } from '../lib/core/native-runtime.js'

const source = path.resolve(import.meta.dirname, '../lib/core/worker.cs')
const code = fs.readFileSync(source,'utf8')
const section = code.slice(code.indexOf('static Dictionary<string, object> CoveredDocument('),
  code.indexOf('static Dictionary<string, object> Uia('))
assert.match(section, /int maxNodes = DocumentNodeLimit\(a\);\s*return ReadDocument\(a, new UiReadBudget\(3500, UiClockMs\), null, maxNodes\);/)
assert.equal(section.match(/new UiReadBudget/g)?.length, 1)
assert.match(section, /UiWalkBounded\(root, 18, Math\.Min\(maxNodes, budget\.Scanned \+ 260\), 3, budget,/)
assert.match(section, /bool approved = BoundWindow\.Enabled && GetB\(a, "documentText", false\);/)
assert.match(section, /UiWalkBounded\(doc, 36, maxNodes, approved \? 300 : 80, budget,/)
assert.equal(section.match(/budget\.Truncated \|\| budget\.HasUnreadableElements/g)?.length, 2)
assert.match(section, /budget\.Scanned \+ 20 < maxNodes && budget\.ElapsedMs \+ 180 < budget\.BudgetMs[\s\S]*return ReadDocument\(a, budget, witness, maxNodes\);/)

const fixture = String.raw`
using System;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using DshComputerUse.Worker;

static class DocumentLimitFixture {
    static readonly JavaScriptSerializer Parser = new JavaScriptSerializer();
    static int Limit(string json) {
        return Program.DocumentNodeLimit(Parser.Deserialize<Dictionary<string,object>>(json));
    }
    static void Check(bool ok) { if (!ok) throw new Exception("document limit mismatch"); }
    static void Walk(Program.UiReadBudget budget, int cap, int width) {
        object root = new object();
        Program.UiWalkBounded(root, 18, cap, 80, budget, x => false,
            x => x == root && width > 0 ? new object() : null,
            x => --width > 0 ? new object() : null);
    }
    static void Exercise(int cap) {
        var budget = new Program.UiReadBudget(3500, () => 0L);
        Walk(budget, Math.Min(cap, budget.Scanned + 260), 800);
        Check(budget.Truncated && budget.Scanned == Math.Min(cap, 260));
        budget = new Program.UiReadBudget(3500, () => 0L);
        // Search, empty surface, and optional refresh all use the same clock and counter.
        Walk(budget, Math.Min(cap, budget.Scanned + 260), 1);
        Walk(budget, cap, 1);
        Check(!budget.Truncated && budget.Scanned == 4);
        if (budget.Scanned + 20 < cap) Walk(budget, Math.Min(cap, budget.Scanned + 260), 3);
        Walk(budget, cap, 800);
        Check(budget.Truncated && budget.Scanned == cap);
    }
    static void ExerciseMatchLimit(int limit) {
        foreach (int width in new[]{limit - 1, limit, limit + 1}) {
            var root = new object();
            var budget = new Program.UiReadBudget(3500, () => 0L);
            int remaining = width;
            var found = Program.UiWalkBounded(root, 36, 1200, limit, budget,
                x => x != root, x => x == root ? new object() : null,
                x => --remaining > 0 ? new object() : null);
            Check(found.Count == Math.Min(width, limit));
            Check(budget.Scanned == found.Count + 1);
            Check(budget.Truncated == (width >= limit));
        }
    }
    static void Main() {
        ExerciseMatchLimit(80);
        ExerciseMatchLimit(300);
        Check(Limit("{}") == 500);
        Exercise(500);
        for (int i = 10; i <= 300; ++i) {
            int cap = Limit("{\"maxNodes\":" + i + "}");
            Check(cap == i);
            Exercise(cap);
        }
        foreach (string value in new[]{"null","false","true","0","-1","9","301","500","2147483648","10.5","\"20\"","[]","{}"}) {
            try { Limit("{\"maxNodes\":" + value + "}"); }
            catch (Exception ex) { if (ex.Message.StartsWith("INVALID_ARGUMENT:")) continue; throw; }
            throw new Exception("invalid document limit accepted");
        }
        Console.WriteLine("ok document node limits: default, 291 explicit bounds, 13 invalid inputs and cumulative scans");
    }
}
`
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-document-limit-'))
try {
  const compiler = path.join(process.env.WINDIR || 'C:/Windows','Microsoft.NET/Framework64/v4.0.30319/csc.exe')
  const test = path.join(dir, 'fixture.cs'), exe = path.join(dir, 'fixture.exe')
  fs.writeFileSync(test, fixture)
  execFileSync(compiler, ['/nologo','/target:exe','/platform:x64','/main:DocumentLimitFixture','/out:'+exe,
    ...workerReferences().map(r=>'/r:'+r),source,test], { windowsHide:true, timeout:30000 })
  process.stdout.write(execFileSync(exe, [], { windowsHide:true, timeout:10000 }))
} finally {
  assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
  fs.rmSync(dir,{recursive:true,force:true})
}
