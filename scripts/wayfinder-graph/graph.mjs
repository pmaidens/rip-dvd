import { issueRef } from "./github.mjs";

function section(body, heading) {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim().toLowerCase() === `## ${heading}`);
  if (start < 0) return [];
  const end = lines.findIndex((line, index) => index > start && /^#{1,2}\s/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

function listedIssues(lines, repo, prefix) {
  return lines.flatMap(line => {
    const item = line.trim().match(prefix)?.[1];
    const local = item?.match(/^#([1-9]\d*)\b/);
    if (local) return [issueRef(repo, local[1])];
    const link = item?.match(/^\[[^\]]+\]\(https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)\)/i);
    if (link && link[1].toLowerCase() === repo) return [issueRef(repo, link[2])];
    return [];
  });
}

function childrenOf(issue) {
  if (issue.children.length) return issue.children;
  const [repo] = issue.id.split("#");
  return listedIssues(section(issue.body, "tickets"), repo, /^[-*] \[[ xX]\]\s+(.*)$/);
}

function blockersOf(issue) {
  if (issue.blockers.length) return issue.blockers;
  const line = issue.body.match(/^Blocked by:\s*((?:#[1-9]\d*)(?:\s*,\s*#[1-9]\d*)*)[ \t]*$/im);
  if (!line) return [];
  const [repo] = issue.id.split("#");
  return [...new Set(line[1].match(/\d+/g).map(number => issueRef(repo, number)))];
}

function scopeTree(roots, children) {
  const descendants = new Set();
  const pending = [...roots];
  while (pending.length) {
    const id = pending.pop();
    if (descendants.has(id)) continue;
    descendants.add(id);
    pending.push(...(children.get(id) || []));
  }
  return descendants;
}

export async function buildGraph(repo, seeds, { discover, read, list }) {
  const selectedMaps = discover ? await list(repo) : seeds;
  const records = new Map();
  async function load(refs) {
    const pending = [...new Set(refs)].filter(ref => !records.has(ref));
    for (const item of await read(pending)) records.set(item.id, item);
  }

  await load(selectedMaps);
  const workstreams = selectedMaps.map(ref => {
    const issue = records.get(ref);
    const specs = listedIssues(section(issue.body, "implementation specs"), repo, /^[-*]\s+(.*)$/);
    return [...new Set([ref, ...specs])];
  });
  const children = new Map();
  let pending = workstreams.flat();
  while (pending.length) {
    await load(pending);
    const branches = [...new Set(pending)].filter(ref => !children.has(ref))
      .map(ref => [ref, childrenOf(records.get(ref)).filter(child => child !== ref)]);
    await load(branches.flatMap(([, subissues]) => subissues));
    const following = [];
    for (const [ref, subissues] of branches) {
      const linked = subissues.filter(child => {
        const ticket = records.get(child);
        if (ticket.parent) return ticket.parent === ref;
        const [repo, parent] = ref.split("#");
        return ticket.id.startsWith(`${repo}#`) &&
          ticket.body.match(/^Part of #[1-9]\d*\s*$/im)?.[0].trim().toLowerCase() === `part of #${parent}`;
      });
      children.set(ref, linked);
      following.push(...linked);
    }
    pending = following;
  }

  const active = workstreams.filter(stream => !discover ||
    [...scopeTree(stream, children)].some(id => records.get(id).state === "OPEN"));
  const selected = [...new Set(active.flat())];
  const scoped = scopeTree(selected, children);
  const parentByChild = new Map();
  for (const [parent, subissues] of children) {
    if (!scoped.has(parent)) continue;
    for (const child of subissues) {
      if (parentByChild.has(child)) continue;
      let ancestor = parent;
      while (ancestor && ancestor !== child) ancestor = parentByChild.get(ancestor);
      if (ancestor === child) {
        throw new Error(`The GitHub subissue hierarchy contains a cycle at ${child}.`);
      }
      parentByChild.set(child, parent);
    }
  }
  const roots = selected.filter(id => !parentByChild.has(id));
  const included = new Set(scoped);
  pending = [...scoped];
  while (pending.length) {
    const following = [...new Set(pending.flatMap(id => blockersOf(records.get(id))))]
      .filter(id => !included.has(id));
    await load(following);
    for (const id of following) included.add(id);
    pending = following;
  }

  const nodes = [...included].map(id => {
    const { body, ...issue } = records.get(id);
    return {
      ...issue,
      parent: parentByChild.get(id) ?? null,
      children: (children.get(id) || []).filter(child => parentByChild.get(child) === id),
      blockers: blockersOf(records.get(id)),
      external: !scoped.has(id),
    };
  });
  return { repo, roots, nodes, updatedAt: new Date().toISOString() };
}
