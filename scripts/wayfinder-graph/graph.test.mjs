import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGraph } from "./graph.mjs";

const repo = "sample/work";
const ref = number => `${repo}#${number}`;
const item = (id, overrides = {}) => ({
  id, title: id, state: "OPEN", body: "", parent: null, children: [], blockers: [],
  ...overrides,
});

test("starts from active maps and follows nested specs and transitive blockers", async () => {
  const map = ref(10);
  const spec = ref(11);
  const ticket = ref(12);
  const nested = ref(13);
  const archived = ref(20);
  const foreign = "sample/prerequisites#5";
  const foundation = "sample/prerequisites#6";
  const records = [
    item(map, { state: "CLOSED", body: "## Implementation specs\n- [Delivery](https://github.com/sample/work/issues/11)" }),
    item(spec, { children: [ticket] }),
    item(ticket, { parent: spec, children: [nested] }),
    item(nested, { state: "CLOSED", parent: ticket, blockers: [foreign] }),
    item(foreign, { blockers: [foundation] }),
    item(foundation, { state: "CLOSED" }),
    item(archived, { state: "CLOSED" }),
  ];
  const read = async ids => ids.map(id => records.find(record => record.id === id));
  const graph = await buildGraph(repo, [], { discover: true, list: async () => [map, archived], read });
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));

  assert.deepEqual(graph.roots, [map, spec]);
  assert.equal(nodes.get(nested).parent, ticket);
  assert.deepEqual(nodes.get(nested).blockers, [foreign]);
  assert.deepEqual(nodes.get(foreign).blockers, [foundation]);
  assert.equal(nodes.get(foundation).external, true);
  assert.equal(nodes.get(foundation).state, "CLOSED");
  assert.equal(nodes.has(archived), false);
});

test("uses matching checklist links and prefers native blockers over body references", async () => {
  const [root, child, blocker, nested, stale] = [10, 11, 12, 13, 14].map(ref);
  const records = [
    item(root, { state: "CLOSED", body: "## Tickets\n- [x] #11 Example\n- [ ] #13 Example" }),
    item(child, { state: "CLOSED", body: "Part of #10\nBlocked by: #12" }),
    item(nested, { body: "Part of #10\nBlocked by: #14", blockers: [blocker] }),
    item(blocker, { state: "CLOSED" }),
  ];
  const read = async ids => ids.map(id => records.find(record => record.id === id));
  const graph = await buildGraph(repo, [root, nested], { discover: false, read });
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));

  assert.deepEqual(graph.roots, [root]);
  assert.deepEqual(nodes.get(root).children, [child, nested]);
  assert.deepEqual(nodes.get(child).blockers, [blocker]);
  assert.deepEqual(nodes.get(nested).blockers, [blocker]);
  assert.equal(nodes.has(stale), false);
});
