import { existsSync } from "node:fs";
import path from "node:path";

const DEFAULT_ROOT_ENV_PATH = path.resolve(import.meta.dirname, "../../../../.env");

export const loadEnvFileIfExists = (envPath: string = DEFAULT_ROOT_ENV_PATH): boolean => {
  if (!existsSync(envPath)) {
    return false;
  }

  process.loadEnvFile(envPath);
  return true;
};
