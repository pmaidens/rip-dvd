/* global dagre */
const get = id => document.getElementById(id);
const svg = get("graph");
const html = (tag, text) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
};
const mark = (tag, attributes, text) => {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (text !== undefined) element.textContent = text;
  return element;
};

function showWarning(message) {
  get("warning").textContent = message;
  get("warning").hidden = false;
}

function showView(view) {
  for (const button of document.querySelectorAll("[data-view]")) {
    const active = button.dataset.view === view;
    get(button.dataset.view).hidden = !active;
    button.setAttribute("aria-pressed", active);
  }
}

function showGraph({ nodes, repo, roots, updatedAt }) {
  const issues = new Map(nodes.map(issue => [issue.id, issue]));
  const groups = new Set(roots);
  const edges = nodes.flatMap(issue => issue.blockers.map(source => ({ source, target: issue.id })));
  const label = issue => issue.id.startsWith(`${repo}#`) ? `#${issue.number}` : issue.id;
  const connects = (edge, id) => edge.source === id || edge.target === id;
  const status = issue => {
    if (issue.state === "CLOSED") return ["closed", "Closed"];
    const open = issue.blockers.filter(id => issues.get(id).state === "OPEN").length;
    if (open) return ["blocked", `Blocked · ${open}`];
    if (groups.has(issue.id) || issue.children.length) return ["parent", "Open parent"];
    if (issue.pr?.state === "OPEN") return ["review", "Open PR"];
    return ["clear", "Blockers clear"];
  };
  let selected = null;
  let layout;
  let box;
  let fullBox;

  function descendants(id) {
    const found = new Set();
    const queue = [id];
    while (queue.length) {
      const next = queue.pop();
      if (found.has(next)) continue;
      found.add(next);
      queue.push(...issues.get(next).children);
    }
    return found;
  }

  function viewBox(next) {
    box = next;
    svg.setAttribute("viewBox", next.join(" "));
  }

  function zoom(scale) {
    const [x, y, w, h] = box;
    const factor = Math.min(Math.max(scale, 140 / w), 3 * fullBox[2] / w);
    viewBox([x + w * (1 - factor) / 2, y + h * (1 - factor) / 2, w * factor, h * factor]);
  }

  function graphGroup(issue) {
    let root = issue;
    while (root.parent) root = issues.get(root.parent);
    return issue.external ? "external" : root.id;
  }

  function render() {
    const scope = get("scope").value;
    const included = scope ? descendants(scope) : new Set(nodes.map(issue => issue.id));
    if (scope) {
      for (const { source, target } of edges) {
        if (graphGroup(issues.get(source)) === scope || graphGroup(issues.get(target)) === scope) {
          included.add(source);
          included.add(target);
        }
      }
    }
    const visible = nodes.filter(issue => included.has(issue.id) &&
      (!get("open-only").checked || issue.state === "OPEN"));
    if (selected && !visible.some(issue => issue.id === selected)) select(null);

    layout = new dagre.graphlib.Graph({ compound: true });
    layout.setGraph({ rankdir: "TB", ranksep: 78, nodesep: 22, edgesep: 12, marginx: 34, marginy: 34 });
    layout.setDefaultEdgeLabel(() => ({}));
    const clusterIds = new Set();
    for (const issue of visible) {
      const id = graphGroup(issue);
      const group = `group:${id}`;
      if (!clusterIds.has(id)) {
        clusterIds.add(id);
        layout.setNode(group, {});
      }
      layout.setNode(issue.id, { width: 138, height: 55 });
      layout.setParent(issue.id, group);
    }
    for (const { source, target } of edges) {
      if (layout.hasNode(source) && layout.hasNode(target)) layout.setEdge(source, target);
    }
    dagre.layout(layout);

    const defs = mark("defs", {});
    const arrow = mark("marker", {
      id: "arrow", viewBox: "0 0 10 10", refX: 9, refY: 5,
      markerWidth: 7, markerHeight: 7, orient: "auto",
    });
    arrow.append(mark("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: "context-stroke" }));
    defs.append(arrow);
    svg.replaceChildren(defs);
    for (const id of clusterIds) {
      const { x, y, width, height } = layout.node(`group:${id}`);
      const left = x - width / 2;
      const top = y - height / 2;
      const name = id === "external" ? "External blockers" : label(issues.get(id));
      svg.append(mark("rect", { class: "cluster", x: left, y: top, width, height, rx: 9 }));
      svg.append(mark("text", { class: "cluster-label", x: left + 10, y: top + 21 }, name));
    }
    for (const edge of layout.edges()) {
      const points = layout.edge(edge).points.map(point => `${point.x},${point.y}`);
      svg.append(mark("polyline", {
        class: "edge", points: points.join(" "), "marker-end": "url(#arrow)",
        "data-source": edge.v, "data-target": edge.w,
      }));
    }
    for (const issue of visible) {
      const { x, y, width, height } = layout.node(issue.id);
      const [kind, text] = status(issue);
      const node = mark("g", {
        class: `node ${kind}`, role: "button", tabindex: 0,
        "data-id": issue.id, "aria-label": `${label(issue)} ${issue.title}. ${text}`,
        transform: `translate(${x - width / 2},${y - height / 2})`,
      });
      node.append(
        mark("rect", { width, height, rx: 6 }),
        mark("text", { x: width / 2, y: 24 }, `#${issue.number}`),
        mark("text", { class: "status", x: width / 2, y: 43 }, text),
        mark("title", {}, `${label(issue)} ${issue.title}`),
      );
      node.addEventListener("click", () => select(issue.id));
      node.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          select(issue.id);
        }
      });
      svg.append(node);
    }
    const { width, height } = layout.graph();
    fullBox = [0, 0, Math.max(width || 0, 200), Math.max(height || 0, 160)];
    if (!visible.length) {
      svg.append(mark("text", { x: 100, y: 80, class: "cluster-label", "text-anchor": "middle" }, "No issues in this view"));
    }
    viewBox(fullBox);
    emphasize();
  }

  function matches(issue) {
    const query = get("find").value.toLowerCase().trim().replace(/^#/, "");
    return !query || `${issue.id} ${issue.title}`.toLowerCase().includes(query);
  }

  function emphasize() {
    const related = selected && new Set([selected, ...edges.filter(edge => connects(edge, selected))
      .flatMap(({ source, target }) => [source, target])]);
    for (const node of svg.querySelectorAll(".node")) {
      const id = node.dataset.id;
      node.classList.toggle("selected", id === selected);
      node.classList.toggle("faded", !matches(issues.get(id)) || Boolean(related && !related.has(id)));
    }
    for (const edge of svg.querySelectorAll(".edge")) {
      const highlight = Boolean(selected && connects(edge.dataset, selected));
      edge.classList.toggle("highlight", highlight);
      edge.classList.toggle("faded", Boolean(selected && !highlight));
    }
  }

  function issueButton(id) {
    const issue = issues.get(id);
    const button = html("button", `${label(issue)} ${issue.title}`);
    button.type = "button";
    button.className = "issue-option";
    button.addEventListener("click", () => {
      showView("dependencies");
      if (!layout.hasNode(id)) {
        get("scope").value = "";
        get("open-only").checked = false;
        render();
      }
      get("find").value = "";
      select(id);
      const node = layout.node(id);
      viewBox([node.x - 230, node.y - 170, 460, 340]);
    });
    return button;
  }

  function select(id) {
    selected = id;
    const detail = get("detail");
    const issue = issues.get(id);
    if (!issue) {
      detail.replaceChildren(html("p", "Select an issue to see its blockers and dependents."));
      emphasize();
      return;
    }
    const link = html("a", `${label(issue)} on GitHub`);
    link.href = issue.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const description = html("dl");
    const add = (heading, ids) => {
      if (!ids.length) return;
      const list = html("ul");
      for (const item of ids) {
        const row = html("li");
        row.append(issueButton(item));
        list.append(row);
      }
      const value = html("dd");
      value.append(list);
      description.append(html("dt", heading), value);
    };
    add("Parent", issue.parent ? [issue.parent] : []);
    add("Direct blockers", issue.blockers);
    add("Direct dependents", edges.filter(edge => edge.source === id).map(edge => edge.target));
    add("Subissues", issue.children);
    const state = status(issue)[1] + (issue.assigned ? " · Assigned on GitHub" : "");
    detail.replaceChildren(html("h2", issue.title), html("p", state), link, description);
    if (issue.pr) {
      const pr = html("a", `${issue.pr.state === "OPEN" ? "Open" : "Merged"} PR #${issue.pr.number}`);
      pr.href = issue.pr.url;
      pr.target = "_blank";
      pr.rel = "noopener noreferrer";
      description.append(pr);
    }
    emphasize();
  }

  function renderHierarchy() {
    const branch = id => {
      const issue = issues.get(id);
      const entry = html("li");
      entry.append(issueButton(id));
      if (issue.children.length) {
        const subissues = html("ul");
        subissues.append(...issue.children.map(branch));
        entry.append(subissues);
      }
      return entry;
    };
    for (const id of roots) {
      const issue = issues.get(id);
      const details = html("details");
      details.open = true;
      const list = html("ul");
      list.append(branch(id));
      details.append(html("summary", `${label(issue)} ${issue.title}`), list);
      get("hierarchy").append(details);
    }
  }

  function mermaid() {
    const ids = new Map(nodes.map((issue, i) => [issue.id, `n${i}`]));
    const lines = ["flowchart TB"];
    const emitGroup = (id, members) => {
      lines.push(`  subgraph g${lines.length}["${id === "external" ? "External blockers" : label(issues.get(id))}"]`);
      for (const member of members) lines.push(`    ${ids.get(member.id)}["${label(member)}"]`);
      lines.push("  end");
    };
    for (const root of roots) emitGroup(root, nodes.filter(issue => graphGroup(issue) === root));
    const external = nodes.filter(issue => issue.external);
    if (external.length) emitGroup("external", external);
    for (const { source, target } of edges) lines.push(`  ${ids.get(source)} --> ${ids.get(target)}`);
    return lines.join("\n");
  }

  const selectScope = get("scope");
  selectScope.append(new Option("All workstreams", ""));
  for (const id of roots) {
    const issue = issues.get(id);
    selectScope.append(new Option(`${label(issue)} ${issue.title}`, id));
  }
  selectScope.addEventListener("change", render);
  get("open-only").addEventListener("change", render);
  get("find").addEventListener("input", emphasize);
  get("find").addEventListener("keydown", event => {
    if (event.key !== "Enter" || !event.target.value.trim()) return;
    const text = event.target.value.trim().replace(/^#/, "");
    const found = nodes.find(issue => issue.id === `${repo}#${text}`) || nodes.find(matches);
    if (found) issueButton(found.id).click();
  });
  for (const button of document.querySelectorAll("[data-view]")) {
    button.addEventListener("click", () => showView(button.dataset.view));
  }
  get("fit").addEventListener("click", () => viewBox(fullBox));
  get("zoom-in").addEventListener("click", () => zoom(.8));
  get("zoom-out").addEventListener("click", () => zoom(1 / .8));

  let drag = null;
  svg.addEventListener("pointerdown", event => {
    if (event.pointerType === "touch" || event.button !== 0 || event.target.closest(".node")) return;
    const matrix = svg.getScreenCTM();
    drag = { x: event.clientX, y: event.clientY, box, scale: matrix.a };
    svg.setPointerCapture(event.pointerId);
    svg.classList.add("dragging");
  });
  svg.addEventListener("pointermove", event => {
    if (!drag) return;
    const [x, y, width, height] = drag.box;
    viewBox([x - (event.clientX - drag.x) / drag.scale, y - (event.clientY - drag.y) / drag.scale, width, height]);
  });
  svg.addEventListener("lostpointercapture", () => {
    drag = null;
    svg.classList.remove("dragging");
  });
  get("copy").addEventListener("click", async () => {
    const source = get("mermaid");
    try {
      await navigator.clipboard.writeText(source.value);
      get("copy-status").textContent = "Copied.";
    } catch {
      source.focus();
      source.select();
      get("copy-status").textContent = "Mermaid source selected.";
    }
  });

  get("snapshot").textContent = `${repo} · ${nodes.length} issues · Updated ${new Date(updatedAt).toLocaleString()}`;
  if (!nodes.length) {
    get("snapshot").textContent = `${repo} · No active Wayfinder maps. Pass issue numbers to view a specific map.`;
    return;
  }
  get("workspace").hidden = false;
  render();
  select(null);
  renderHierarchy();
  get("mermaid").value = mermaid();
}

async function load() {
  try {
    const response = await fetch("/api/graph");
    const { error, graph, warning } = await response.json();
    if (!response.ok) throw new Error(error);
    showGraph(graph);
    if (warning) showWarning(warning);
  } catch (error) {
    get("snapshot").textContent = "Wayfinder graph unavailable";
    showWarning(error.message);
  }
}

load();
