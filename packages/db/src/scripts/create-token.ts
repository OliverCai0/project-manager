/**
 * Create an API token for an agent/runner. Prints the token ONCE; only its hash is stored.
 *
 *   DATABASE_URL=... pnpm token:create --name "claude-code" --principal agent:claude-code --scopes read,write
 */
import { parseArgs } from "node:util";
import { TokenScope } from "@pm/shared";
import { apiTokens, generateToken, getDb } from "../index";

async function main() {
  const { values } = parseArgs({
    options: {
      name: { type: "string" },
      principal: { type: "string" },
      scopes: { type: "string", default: "read,write" },
    },
  });
  if (!values.name || !values.principal) {
    console.error("usage: --name <name> --principal <agent:x|runner:x> [--scopes read,write,admin]");
    process.exit(1);
  }
  const scopes = (values.scopes ?? "").split(",").map((s) => TokenScope.parse(s.trim()));
  const { token, hash, prefix } = generateToken();
  await getDb()
    .insert(apiTokens)
    .values({ name: values.name, principal: values.principal, tokenHash: hash, prefix, scopes });
  console.log(`Created token "${values.name}" (${values.principal}, scopes: ${scopes.join(",")})`);
  console.log("Store it now — it will not be shown again:\n");
  console.log(token);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
