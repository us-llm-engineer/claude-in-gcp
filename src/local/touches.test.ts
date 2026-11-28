// Touch extraction: slim hard tests, one per edge.
import { describe, expect, it } from "vitest";
import { bashEdits, bashReads, extractTouches } from "./touches.js";

const read = (input: object) => ({ toolName: "Read", toolInput: input });
describe("Read ranges", () => {
  it("offset and limit give an inclusive range", () => expect(extractTouches([read({ file_path: "/a.ts", offset: 10, limit: 5 })]).reads).toEqual([{ file: "/a.ts", ranges: [[10, 14]], snippets: undefined }]));
  it("a limit alone starts at line 1; no offset and no limit is the whole file", () => {
    expect(extractTouches([read({ file_path: "/a.ts", limit: 3 })]).reads[0]!.ranges).toEqual([[1, 3]]);
    expect(extractTouches([read({ file_path: "/a.ts" })]).reads[0]!.ranges).toBeUndefined();
  });
  it("a whole-file read stays whole when a ranged read of the same file follows", () => {
    expect(extractTouches([read({ file_path: "/a.ts" }), read({ file_path: "/a.ts", offset: 5, limit: 2 })]).reads[0]!.ranges).toBeUndefined();
  });
  it("a Read with no path or a negative offset is ignored or clamped, never thrown", () => {
    expect(extractTouches([read({}), read({ file_path: "/a.ts", offset: -4, limit: 2 })]).reads).toHaveLength(1);
  });
});
describe("edits and shell reads", () => {
  it("Edit and MultiEdit keep the new text; Write is a whole-file edit; other tools touch nothing", () => {
    const t = extractTouches([{ toolName: "Edit", toolInput: { file_path: "/a.ts", new_string: "x" } }, { toolName: "MultiEdit", toolInput: { file_path: "/a.ts", edits: [{ new_string: "y" }, { new_string: "" }] } }, { toolName: "Write", toolInput: { file_path: "/b.ts" } }, { toolName: "Grep", toolInput: { path: "/c.ts" } }]);
    expect(t.edits).toEqual([{ file: "/a.ts", ranges: undefined, snippets: ["x", "y"] }, { file: "/b.ts", ranges: undefined, snippets: undefined }]);
    expect(t.reads).toEqual([]);
  });
  it("sed -n S,Ep and cat are reads; a flag-only or extensionless target is not", () => {
    expect(bashReads("sed -n '5,9p' src/a.ts && cat b.py")).toEqual([{ file: "src/a.ts", ranges: [[5, 9]] }, { file: "b.py" }]);
    expect(bashReads("cat -n README")).toEqual([]);
    expect(bashReads("ls src; echo hi")).toEqual([]);
  });
});

describe("Edits made through Bash (bug order 2026-11-13)", () => {
  it("sed -i names its file, with no lines", () => {
    expect(bashEdits("sed -i 's/a/b/' tests/crosssystem/conftest.py").edits).toEqual([{ file: "tests/crosssystem/conftest.py", bash: true }]);
    expect(bashEdits("sed -i.bak -e 's/a/b/' -e 's/c/d/' x.py y.py").edits.map((e) => e.file)).toEqual(["x.py", "y.py"]);
  });
  it("a heredoc appended with >> gives its text; a heredoc with > is a whole-file write", () => {
    const app = bashEdits("cat >> tests/payments/conftest.py <<'EOF'\ndef fix():\n    pass\nEOF").edits;
    expect(app).toEqual([{ file: "tests/payments/conftest.py", snippets: ["def fix():\n    pass"] }]);
    const whole = bashEdits("cat > new_mod.py <<EOF\nx = 1\nEOF").edits;
    expect(whole).toEqual([{ file: "new_mod.py" }]);
  });
  it("a redirect without text, tee, cp and mv onto a source file are Bash edits with unknown lines", () => {
    expect(bashEdits("echo hi > a.py").edits).toEqual([{ file: "a.py", bash: true }]);
    expect(bashEdits("printf x | tee b.py").edits).toEqual([{ file: "b.py", bash: true }]);
    expect(bashEdits("cp /tmp/x.py src/c.py").edits).toEqual([{ file: "src/c.py", bash: true }]);
  });
  it("git apply, patch and python writes name no file: counted as unseen", () => {
    expect(bashEdits("git apply fix.patch")).toEqual({ edits: [], unseen: 1 });
    expect(bashEdits("python3 -c \"open('f.py','w').write('x')\"").unseen).toBe(1);
  });
  it("noise is not an edit: /dev/null, 2>&1, a plain read, a non-source file", () => {
    for (const c of ["ls 2>&1 | head", "cat a.py > /dev/null", "grep x a.py", "echo x > notes", "pytest -q 2>&1"]) expect(bashEdits(c)).toEqual({ edits: [], unseen: 0 });
  });
  it("extractTouches adds them to edits and counts unseen; a located Edit of the same file clears the bash flag", () => {
    const t = extractTouches([{ toolName: "Bash", toolInput: { command: "sed -i 's/a/b/' m.py" } }, { toolName: "Edit", toolInput: { file_path: "m.py", new_string: "b" } }, { toolName: "Bash", toolInput: { command: "git apply p.diff" } }]);
    expect(t.edits).toEqual([{ file: "m.py", ranges: undefined, snippets: ["b"] }]);
    expect(t.unseen).toBe(1);
  });
});
