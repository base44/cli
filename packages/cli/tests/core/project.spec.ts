import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SITE,
  readProjectConfig,
  readProjectSettingsOrDefaults,
} from "@/core/project/index.js";
import { resolvePluginRoot } from "@/core/project/plugins.js";
import { mergeProjectAndPluginEntities } from "@/core/resources/entity/merge.js";

const FIXTURES_DIR = resolve(__dirname, "../fixtures");

async function writeJson(path: string, data: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(data, null, 2));
}

describe("readProjectConfig", () => {
  // Success cases
  it("reads basic project config", async () => {
    const result = await readProjectConfig(resolve(FIXTURES_DIR, "basic"));

    expect(result.project.name).toBe("Basic Test Project");
    expect(result.entities).toEqual([]);
    expect(result.functions).toEqual([]);
    expect(result.agents).toEqual([]);
  });

  it("defaults the site commands a block does not name", async () => {
    const result = await readProjectConfig(resolve(FIXTURES_DIR, "with-site"));

    // The one field the fixture names survives; the rest come from the schema.
    expect(result.project.site).toEqual({
      outputDirectory: "site-output",
      buildCommand: "npm run build",
      installCommand: "npm install",
    });
  });

  it("defaults every site command for an empty block", async () => {
    const result = await readProjectConfig(
      resolve(FIXTURES_DIR, "with-site-defaults"),
    );

    expect(result.project.site).toEqual({
      buildCommand: "npm run build",
      installCommand: "npm install",
    });

    // Neither defaults: their absence says "no frontend to run here" and
    // "nothing built to upload", which a default would erase.
    expect(result.project.site?.serveCommand).toBeUndefined();
    expect(result.project.site?.outputDirectory).toBeUndefined();
  });

  it("leaves a project with no site block without a site", async () => {
    // What every "is there a site?" check keys on — a backend-only project.
    const result = await readProjectConfig(resolve(FIXTURES_DIR, "basic"));

    expect(result.project.site).toBeUndefined();
  });

  it("reads project with entities", async () => {
    const result = await readProjectConfig(
      resolve(FIXTURES_DIR, "with-entities"),
    );

    expect(result.entities).toHaveLength(2);
    expect(result.entities.map((e) => e.name)).toContain("Customer");
    expect(result.entities.map((e) => e.name)).toContain("Product");
    expect(result.functions).toEqual([]);
    expect(result.agents).toEqual([]);
  });

  it("reads project with functions and entities", async () => {
    const result = await readProjectConfig(
      resolve(FIXTURES_DIR, "with-functions-and-entities"),
    );

    expect(result.entities).toHaveLength(1);
    expect(result.entities[0].name).toBe("Order");
    expect(result.functions).toHaveLength(1);
    expect(result.functions[0].name).toBe("process-order");
    expect(result.functions[0].entry).toBe("entry.ts");
    expect(result.agents).toEqual([]);
  });

  it("reads project plugins with automatic entity merging and namespaced functions", async () => {
    const result = await readProjectConfig(
      resolve(FIXTURES_DIR, "with-config-plugins"),
    );

    expect(result.entities.map((entity) => entity.name).sort()).toEqual([
      "AppOnly",
      "Customer",
      "Invoice",
    ]);

    const customer = result.entities.find(
      (entity) => entity.name === "Customer",
    );
    expect(customer?.properties).toHaveProperty("company");
    expect(customer?.properties).toHaveProperty("tier");
    expect(customer?.required).toEqual(["company", "tier"]);
    expect(customer?.source).toEqual({ type: "plugin", namespace: "crm" });

    const appOnly = result.entities.find((entity) => entity.name === "AppOnly");
    expect(appOnly?.source).toEqual({ type: "project" });

    expect(result.functions.map((fn) => fn.name).sort()).toEqual([
      "billing__createInvoice",
      "crm__syncCustomer",
    ]);

    const crmFunction = result.functions.find(
      (fn) => fn.name === "crm__syncCustomer",
    );
    expect(crmFunction).toMatchObject({
      source: {
        type: "plugin",
        namespace: "crm",
      },
    });
  });

  it("throws when a local function collides with a namespaced plugin function", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "base44-plugin-collision-"));
    try {
      await mkdir(join(tmpDir, "base44/functions/local"), { recursive: true });
      await mkdir(join(tmpDir, "plugins/crm/base44/functions/sync-customer"), {
        recursive: true,
      });

      await writeJson(join(tmpDir, "base44/config.jsonc"), {
        name: "Collision App",
        plugins: [{ source: "../plugins/crm" }],
      });
      await writeJson(join(tmpDir, "base44/functions/local/function.jsonc"), {
        name: "crm__syncCustomer",
        entry: "entry.ts",
      });
      await writeFile(
        join(tmpDir, "base44/functions/local/entry.ts"),
        "export default async function handler() {}",
      );

      await writeJson(join(tmpDir, "plugins/crm/base44/config.jsonc"), {
        name: "CRM Plugin",
        plugin: { namespace: "crm" },
      });
      await writeJson(
        join(
          tmpDir,
          "plugins/crm/base44/functions/sync-customer/function.jsonc",
        ),
        {
          name: "syncCustomer",
          entry: "entry.ts",
        },
      );
      await writeFile(
        join(tmpDir, "plugins/crm/base44/functions/sync-customer/entry.ts"),
        "export default async function handler() {}",
      );

      await expect(readProjectConfig(tmpDir)).rejects.toThrow(
        /Duplicate function name "crm__syncCustomer"/,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("resolves absolute plugin source paths", () => {
    const pluginRoot = resolve(FIXTURES_DIR, "with-config-plugins/plugins/crm");

    expect(resolvePluginRoot(pluginRoot, resolve(FIXTURES_DIR, "basic"))).toBe(
      pluginRoot,
    );
  });

  it("reads project with agents", async () => {
    const result = await readProjectConfig(
      resolve(FIXTURES_DIR, "with-agents"),
    );

    expect(result.agents).toHaveLength(3);
    expect(result.agents.map((a) => a.name)).toContain("customer_support");
    expect(result.agents.map((a) => a.name)).toContain("data_analyst");
    expect(result.agents.map((a) => a.name)).toContain("order_assistant");

    const customerSupport = result.agents.find(
      (a) => a.name === "customer_support",
    );
    expect(customerSupport?.tool_configs).toHaveLength(1);
    expect(customerSupport?.whatsapp_greeting).toBe(
      "Hi! I'm your support assistant. How can I help you today?",
    );
  });

  it("reads project with agent skills", async () => {
    const result = await readProjectConfig(
      resolve(FIXTURES_DIR, "with-agent-skills"),
    );

    expect(result.agentSkills).toEqual([
      {
        name: "weekly-report",
        description: "Summarize the week.",
        body: "Read tasks from the last 7 days and group them.",
      },
    ]);
  });

  // Error cases
  it("throws when no config file exists", async () => {
    await expect(
      readProjectConfig(resolve(FIXTURES_DIR, "no-config")),
    ).rejects.toThrow(/Project root not found/);
  });

  it("throws on invalid JSON syntax", async () => {
    // The layout it would have named is unknown, so a command that pushes
    // resources must not guess it.
    await expect(
      readProjectConfig(resolve(FIXTURES_DIR, "invalid-json")),
    ).rejects.toThrow();
  });

  it("defaults an invalid app name", async () => {
    const { project } = await readProjectConfig(
      resolve(FIXTURES_DIR, "invalid-config-schema"),
    );

    expect(project.name).toBe("base44-app");
  });

  it.each([
    { visibility: "Private" },
    { entitiesDir: 42 },
    { plugins: [{ source: "" }] },
    { plugin: { namespace: "has spaces" } },
  ])("throws on an invalid access or layout field: %o", async (field) => {
    const tmpDir = await mkdtemp(join(tmpdir(), "b44-invalid-layout-"));
    try {
      await mkdir(join(tmpDir, "base44"), { recursive: true });
      await writeJson(join(tmpDir, "base44", "config.jsonc"), {
        name: "app",
        ...field,
      });

      await expect(readProjectConfig(tmpDir)).rejects.toThrow(
        /Invalid project configuration/,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("still requires a config to load resources, even in a package", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "b44-no-config-"));
    try {
      await writeJson(join(tmpDir, "package.json"), { name: "app" });

      await expect(readProjectConfig(tmpDir)).rejects.toThrow(
        /Project root not found/,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws on invalid entity file", async () => {
    await expect(
      readProjectConfig(resolve(FIXTURES_DIR, "invalid-entity")),
    ).rejects.toThrow();
  });

  it("throws on invalid agent file", async () => {
    await expect(
      readProjectConfig(resolve(FIXTURES_DIR, "invalid-agent")),
    ).rejects.toThrow();
  });

  it("throws on invalid agent skill file", async () => {
    await expect(
      readProjectConfig(resolve(FIXTURES_DIR, "invalid-agent-skill")),
    ).rejects.toThrow(/Invalid skill file/);
  });

  describe("file buckets", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("ignores invalid bucket files by default", async () => {
      vi.stubEnv("BASE44_FILE_BUCKETS", undefined);
      const { fileBuckets } = await readProjectConfig(
        resolve(FIXTURES_DIR, "invalid-file-bucket"),
      );
      expect(fileBuckets).toEqual([]);
    });

    it("reads the project's file buckets when enabled", async () => {
      vi.stubEnv("BASE44_FILE_BUCKETS", "1");
      const { fileBuckets } = await readProjectConfig(
        resolve(FIXTURES_DIR, "with-file-buckets"),
      );
      expect(fileBuckets.map((b) => b.name)).toEqual(["Contracts"]);
      expect(fileBuckets[0].raw).toContain("// Sent to the platform");
    });

    it("rejects invalid bucket files when enabled", async () => {
      vi.stubEnv("BASE44_FILE_BUCKETS", "1");
      await expect(
        readProjectConfig(resolve(FIXTURES_DIR, "invalid-file-bucket")),
      ).rejects.toThrow(/Invalid file bucket/);
    });
  });

  it("throws on duplicate agent names", async () => {
    await expect(
      readProjectConfig(resolve(FIXTURES_DIR, "duplicate-agent-names")),
    ).rejects.toThrow(/Duplicate agent name/);
  });

  it("throws on duplicate entity names", async () => {
    await expect(
      readProjectConfig(resolve(FIXTURES_DIR, "duplicate-entity-names")),
    ).rejects.toThrow(/Duplicate entity name/);
  });

  it("throws on duplicate plugin namespaces", async () => {
    await expect(
      readProjectConfig(resolve(FIXTURES_DIR, "plugin-duplicate-namespaces")),
    ).rejects.toThrow(/plugins\/one.*plugins\/two/s);
  });

  it("throws when plugins define the same entity name", async () => {
    await expect(
      readProjectConfig(
        resolve(
          FIXTURES_DIR,
          "plugin-validation-errors/duplicate-plugin-entities",
        ),
      ),
    ).rejects.toThrow(/plugins\/crm.*plugins\/billing/s);
  });

  it("throws when a project entity overrides plugin properties", async () => {
    await expect(
      readProjectConfig(
        resolve(FIXTURES_DIR, "plugin-validation-errors/entity-override"),
      ),
    ).rejects.toThrow(/Cannot override plugin-defined property/);
  });

  it("throws when a plugin defines plugins", async () => {
    await expect(
      readProjectConfig(
        resolve(FIXTURES_DIR, "plugin-validation-errors/plugin-with-plugins"),
      ),
    ).rejects.toThrow(/Plugin projects cannot define plugins/);
  });
});

describe("readProjectSettingsOrDefaults", () => {
  it("falls back to defaults in a package without a config", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "b44-no-config-"));
    try {
      await writeJson(join(tmpDir, "package.json"), { name: "app" });

      const project = await readProjectSettingsOrDefaults(tmpDir);

      expect(project).toMatchObject({
        name: "base44-app",
        site: DEFAULT_SITE,
        root: tmpDir,
        configPath: join(tmpDir, "base44", "config.jsonc"),
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("still fails outside any package", async () => {
    await expect(
      readProjectSettingsOrDefaults(resolve(FIXTURES_DIR, "no-config")),
    ).rejects.toThrow(/Project root not found/);
  });

  it("falls back to the default config when the file does not parse", async () => {
    const project = await readProjectSettingsOrDefaults(
      resolve(FIXTURES_DIR, "invalid-json"),
    );

    expect(project.name).toBe("base44-app");
    expect(project.site).toEqual(DEFAULT_SITE);
  });

  it("keeps the valid fields of an invalid config", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "b44-invalid-"));
    try {
      await mkdir(join(tmpDir, "base44"), { recursive: true });
      await writeJson(join(tmpDir, "base44", "config.jsonc"), {
        name: "",
        entitiesDir: 42,
        site: { installCommand: "npm ci", buildCommand: 5 },
      });

      const project = await readProjectSettingsOrDefaults(tmpDir);

      expect(project).toMatchObject({
        name: "base44-app",
        entitiesDir: "entities",
        site: { installCommand: "npm ci", buildCommand: "npm run build" },
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("mergeProjectAndPluginEntities", () => {
  const pluginCustomer = {
    name: "Customer",
    type: "object" as const,
    source: { type: "plugin" as const, namespace: "crm" },
    properties: {
      company: { type: "string" },
    },
    required: ["company"],
  };

  it("rejects empty string metadata overrides", () => {
    expect(() =>
      mergeProjectAndPluginEntities(
        [
          {
            name: "Customer",
            type: "object",
            source: { type: "project" },
            title: "",
            properties: {
              tier: { type: "string" },
            },
          },
        ],
        [pluginCustomer],
        "base44/config.jsonc",
      ),
    ).toThrow(/cannot override fields: title/);
  });

  it("explains required fields must be project-added fields", () => {
    expect(() =>
      mergeProjectAndPluginEntities(
        [
          {
            name: "Customer",
            type: "object",
            source: { type: "project" },
            properties: {
              tier: { type: "string" },
            },
            required: ["company"],
          },
        ],
        [pluginCustomer],
        "base44/config.jsonc",
      ),
    ).toThrow(/only mark project-added properties as required.*company/s);
  });
});
