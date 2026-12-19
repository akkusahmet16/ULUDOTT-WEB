import { randomBytes } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setPanelPassword } from "../src/modules/admin/application/panel-password.ts";
import { closeDatabase } from "../src/lib/database/client.ts";

const localDir = join(process.cwd(), ".local");
const output = join(localDir, "admin-panel-password.txt");
const tempOutput = join(
  localDir,
  `.admin-panel-password.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
);
const password = randomBytes(24).toString("base64url");

try {
  // Dizin ve geçici dosya DB şifresi değiştirilmeden önce 0700/0600 olarak hazırlanır.
  await mkdir(localDir, { recursive: true, mode: 0o700 });
  await chmod(localDir, 0o700);
  await writeFile(tempOutput, `${password}\n`, { mode: 0o600, flag: "wx" });
  await chmod(tempOutput, 0o600);

  await setPanelPassword(password);
  await rename(tempOutput, output);
  await chmod(output, 0o600);
  console.log(`Özel şifre yenilendi. Yalnız yerel dosya: ${output}`);
} catch (error) {
  await rm(tempOutput, { force: true }).catch(() => {});
  throw error;
} finally {
  await closeDatabase();
}
