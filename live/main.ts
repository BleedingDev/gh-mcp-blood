import { accessSync, constants } from "node:fs";
import { resolve } from "node:path";
import { actions } from "../probe/measure";
import { serve } from "./server";
process.umask(0o077);
const required = (key: string) => {
  const value = process.env[key];
  if (!value) throw Error(`Missing ${key}`);
  return value;
};
const target = {
  repo: required("GH_REPOSITORY"),
  repositoryId: Number(required("GH_REPOSITORY_ID")),
  branch: required("GH_BRANCH"),
};
const executable = resolve(".local/digest");
accessSync(executable, constants.X_OK);
const port = Number(process.env.PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw Error("Invalid PORT");
const server = serve({
  target,
  executable,
  port,
  path: ".local/live.sqlite",
  token: required("GH_MCP_BLOOD_TOKEN"),
  secret: required("GITHUB_WEBHOOK_SECRET"),
  log: actions(target.repo, required("GH_ACTIONS_READ_TOKEN")).log,
});
console.log(
  `Listening for ${target.repo} on ${target.branch}: ${server.url}github (webhooks), ${server.url}mcp (bearer required)`,
);
