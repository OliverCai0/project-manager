import { listApps } from "@pm/api";
import { getDb } from "@pm/db";
import { getOwnerLogin } from "@/auth";
import { CommandPalette } from "./command-palette";

/** Server wrapper: mounts the command palette only for the signed-in owner (PM-8). */
export async function PaletteMount() {
  if (!(await getOwnerLogin())) return null;
  const apps = (await listApps(getDb())).map((a) => ({ key: a.key, name: a.name }));
  return <CommandPalette apps={apps} />;
}
