const MODULE_RESOLUTION_ERROR_CODES = new Set([
  "ERR_MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_INVALID_MODULE_SPECIFIER",
  "ERR_UNKNOWN_FILE_EXTENSION"
]);

const SAFE_MODULE_FAILURES = new Set([
  "super-admin-profile-api-module-resolution-failed",
  "super-admin-profile-api-module-evaluation-failed",
  "super-admin-profile-api-module-export-mismatch"
]);

export class SuperAdminProfileBrowserModuleError extends Error {
  constructor(category) {
    super("The guarded Super Admin API module set could not be loaded safely.");
    this.name = "SuperAdminProfileBrowserModuleError";
    this.failureCategory = SAFE_MODULE_FAILURES.has(category)
      ? category
      : "super-admin-profile-api-module-evaluation-failed";
  }
}

/** Load exactly the API modules needed by the guarded profile-browser worker. */
export async function loadSuperAdminProfileBrowserModules(importer = (specifier) => import(specifier)) {
  const modules = {};
  for (const [name, specifier] of [
    ["authFactory", "./auth-factory.js"],
    ["profileStore", "./profile-store.js"],
    ["server", "./server.js"],
    ["auth", "./auth.js"]
  ]) {
    try {
      modules[name] = await importer(specifier);
    } catch (error) {
      if (SAFE_MODULE_FAILURES.has(error?.failureCategory)) {
        throw new SuperAdminProfileBrowserModuleError(error.failureCategory);
      }
      const category = MODULE_RESOLUTION_ERROR_CODES.has(error?.code)
        ? "super-admin-profile-api-module-resolution-failed"
        : "super-admin-profile-api-module-evaluation-failed";
      throw new SuperAdminProfileBrowserModuleError(category);
    }
  }

  const valid = typeof modules.authFactory?.createAuth === "function" &&
    typeof modules.profileStore?.createProfileStore === "function" &&
    typeof modules.server?.start === "function" &&
    modules.auth?.database && typeof modules.auth.database.query === "function" &&
    typeof modules.auth.closeAuthDatabase === "function";
  if (!valid) throw new SuperAdminProfileBrowserModuleError("super-admin-profile-api-module-export-mismatch");

  return {
    createAuth: modules.authFactory.createAuth,
    createProfileStore: modules.profileStore.createProfileStore,
    start: modules.server.start,
    auth: modules.auth
  };
}
