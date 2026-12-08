// A composite action exposes an output only through an explicit `value:` mapping.
// Without it every output reads empty in the calling workflow (seen on a real
// run: runs-json was empty while the step itself set it).
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")

const root = path.join(__dirname, "..")
const actionYml = fs.readFileSync(path.join(root, "action.yml"), "utf8")
const runJs = fs.readFileSync(path.join(root, "scripts", "run.js"), "utf8")

const outputsBlock = actionYml.split("\noutputs:\n")[1].split("\nruns:\n")[0]
const declared = [...outputsBlock.matchAll(/^ {2}([a-z-]+):$/gm)].map((m) => m[1])
const setOutputs = [...new Set([...runJs.matchAll(/setOutput\("([a-z-]+)"/g)].map((m) => m[1]))]

test("the step that sets outputs has the id the output mappings read", () => {
  assert.match(actionYml, /- name: Run 2027 eval\n {6}id: eval\n/)
})

test("every declared output maps to the same-named step output", () => {
  for (const name of declared) {
    assert.match(outputsBlock, new RegExp(`^ {2}${name}:\\n(?: {4}.*\\n)*? {4}value: \\$\\{\\{ steps\\.eval\\.outputs\\.${name} \\}\\}$`, "m"), name)
  }
})

test("every output the script sets is declared", () => {
  assert.deepEqual(setOutputs.filter((name) => !declared.includes(name)), [])
})
