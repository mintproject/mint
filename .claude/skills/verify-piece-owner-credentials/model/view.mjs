// Plain-words view for /statechart on PieceOwnerCredential.tla.
// r1 is Alice's run, r2 is Carol's run. Bob owns the piece and its token.
const who = { r1: "Alice", r2: "Carol" };

const runText = (v, r) => {
  const n = who[r];
  switch (v.run[r]) {
    case "idle": return `${n} has not submitted`;
    case "resolved": return `${n} bound v${v.bound[r]}, no run row yet`;
    case "checking": return `${n}'s run row written, version not read again yet`;
    case "active": return `${n}'s run is running`;
    case "fetching_old": return `${n}'s step asks for old v${v.bound[r]}`;
    case "fetched": return v.result[r] === "ok"
      ? `${n}'s step got the token`
      : `${n}'s step got SECRET_REMOVED`;
    case "ended": return `${n}'s run ended`;
    case "refused": return `${n}'s submit was refused`;
    default: return `${n}: ${v.run[r]}`;
  }
};

const tokenText = (v) => {
  const kept = v.retained.length ? `, copy of v${v.retained.join(", v")} kept` : "";
  return v.live === 0 ? `token row gone${kept}` : `token v${v.live} live${kept}`;
};

const ownerText = (v) => {
  const parts = [];
  if (v.repl === "found") parts.push(`Bob's replace read v${v.replSeen}`);
  if (v.repl === "retained") parts.push("Bob's replace kept a copy, new version not live yet");
  if (v.purge === "listed") parts.push("purge listed the kept copies");
  if (v.purge === "deleting") parts.push(`purge will delete the copy of v${v.target}`);
  const owner = {
    deleting: "Bob's delete passed its check",
    deleting_versions: "Bob's delete removed the row",
    deleted: "Bob deleted the token",
    revoking: "Bob revokes the token",
    revoking_versions: "Bob's revoke removed the row",
    revoked: "Bob revoked the token",
  }[v.owner];
  if (owner) parts.push(owner);
  return parts;
};

const runsShown = (v) => Object.keys(who).filter((r) => v.run[r] !== "idle" || r === "r1");

export const title = "A piece owner's token and the runs that bind it";

export const state = (v) =>
  [...runsShown(v).map((r) => runText(v, r)), tokenText(v), ...ownerText(v)].join(" · ");

export const group = (v) =>
  Object.values(v.result).some((x) => x === "purged" || x === "deleted")
    ? "broken"
    : Object.values(v.run).some((x) => x === "resolved") ? "window" : "normal";

export const colors = { normal: "blue", window: "yellow", broken: "pink" };

const changed = (from, to) =>
  Object.keys(who).find((r) => from.run[r] !== to.run[r] || from.result[r] !== to.result[r]);

export const step = (action, from, to) => {
  const n = who[changed(from, to)] ?? "a run";
  switch (action) {
    case "Resolve": return `${n} submits; the adapter binds the live version`;
    case "InsertRun": return `the adapter writes ${n}'s run row`;
    case "Recheck": return `the adapter reads ${n}'s bound version again`;
    case "FetchLive": return `${n}'s step asks for the token`;
    case "FetchOld": return `the adapter reads the kept copy for ${n}`;
    case "EndRun": return `${n}'s run ends`;
    case "ReplFind": return "Bob replaces the token; the adapter reads the row";
    case "ReplRetain": return "the adapter keeps a copy of the current version";
    case "ReplUpdate": return "the adapter makes the new version live";
    case "PurgeList": return "the purge lists the kept copies";
    case "PurgeCheck": return to.purge === "deleting"
      ? "the purge finds no running run bound to it"
      : to.retained.length < from.retained.length
        ? "the purge finds no running run bound to a kept copy and deletes it"
        : "the purge checks a kept copy";
    case "PurgeDelete": return "the purge deletes the kept copy";
    case "DelCheck": return to.owner === "deleted"
      ? "Bob deletes the token; no running run is bound, so the row and its copies go"
      : "Bob deletes the token; the check finds no running run";
    case "DelRow": return "the adapter deletes the token row";
    case "DelVersions": return "the adapter deletes the kept copies";
    case "RevStart": return "Bob revokes the token";
    case "RevRow": return "the revoke deletes the token row";
    case "RevVersions": return "the revoke deletes the kept copies";
    case "Done": return "nothing is left to do";
    default: return action;
  }
};
