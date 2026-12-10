import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const item = "number title state url repository { nameWithOwner }";
const pageInfo = "pageInfo { hasNextPage endCursor }";
const connections = `${pageInfo} nodes { ${item} }`;
const fields = `
  ${item}
  body
  parent { ${item} }
  assignees { totalCount }
  closedByPullRequestsReferences(first:20, includeClosedPrs:true) {
    nodes { number url state }
  }
  subIssues(first:50) { ${connections} }
  blockedBy(first:50) { ${connections} }
`;

export async function gh(args) {
  try {
    const { stdout } = await run("gh", args, {
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Install the GitHub CLI (gh) and run gh auth login.");
    if (error.killed) throw new Error("The GitHub CLI request timed out.");
    throw new Error(error.stderr?.trim() || "The GitHub CLI did not return JSON.");
  }
}

async function query(body) {
  const result = await gh(["api", "graphql", "-f", `query=query { ${body} }`]);
  if (result.errors?.length || !result.data) {
    throw new Error(result.errors?.[0]?.message || "GitHub returned no data.");
  }
  return result.data;
}

function repository(name, body) {
  const [owner, repo] = name.split("/").map(part => JSON.stringify(part));
  return `repository(owner:${owner},name:${repo}) { ${body} }`;
}

function issue(ref, fields) {
  const [repo, number] = ref.split("#");
  return repository(repo, `issue(number:${Number(number)}) { ${fields} }`);
}

export function issueRef(repo, number) {
  return `${repo.toLowerCase()}#${number}`;
}

function refOf(issue) {
  return issueRef(issue.repository.nameWithOwner, issue.number);
}

async function pages(connection, nextPage) {
  const nodes = [...connection.nodes];
  while (connection.pageInfo.hasNextPage) {
    const cursor = connection.pageInfo.endCursor;
    if (!cursor) throw new Error("GitHub returned a page with no cursor.");
    connection = await nextPage(JSON.stringify(cursor));
    nodes.push(...connection.nodes);
  }
  return nodes;
}

export async function listMaps(repo) {
  const read = async (cursor = "null") => {
    const fields = `issues(first:50, after:${cursor}, labels:["wayfinder:map"]) {
      ${pageInfo} nodes { number }
    }`;
    const { repository: result } = await query(repository(repo, fields));
    if (!result) throw new Error(`GitHub repository ${repo} is unavailable.`);
    return result.issues;
  };
  const items = await pages(await read(), read);
  return items.map(({ number }) => issueRef(repo, number));
}

async function issueConnection(firstPage, ref, name) {
  return pages(firstPage, async cursor => {
    const data = await query(issue(ref, `${name}(first:50, after:${cursor}) { ${connections} }`));
    return data.repository.issue[name];
  });
}

async function readBatch(refs) {
  const aliases = refs.map((ref, index) => `r${index}: ${issue(ref, fields)}`);
  const data = await query(aliases.join("\n"));
  return Promise.all(refs.map(async (ref, index) => {
    const row = data[`r${index}`]?.issue;
    if (!row) throw new Error(`GitHub issue ${ref} is unavailable.`);
    const [children, blockers] = await Promise.all([
      issueConnection(row.subIssues, ref, "subIssues"),
      issueConnection(row.blockedBy, ref, "blockedBy"),
    ]);
    const { number, title, state, body, url } = row;
    const prs = row.closedByPullRequestsReferences.nodes;
    const pr = prs.find(candidate => candidate.state === (state === "OPEN" ? "OPEN" : "MERGED"));
    return {
      id: ref, number, title, state, body, url,
      parent: row.parent && refOf(row.parent),
      children: children.map(refOf),
      blockers: blockers.map(refOf),
      assigned: row.assignees.totalCount > 0,
      pr,
    };
  }));
}

export async function readIssues(refs) {
  const batches = [];
  for (let start = 0; start < refs.length; start += 16) {
    batches.push(refs.slice(start, start + 16));
  }
  const issues = [];
  for (const batch of batches) issues.push(...await readBatch(batch));
  return issues;
}
