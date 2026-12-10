import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

function patchFile(path, patchFn) {
  const full = resolve(root, path);
  if (!existsSync(full)) {
    console.warn(`[patch-deps] skip (missing): ${path}`);
    return;
  }
  const before = readFileSync(full, "utf8");
  const after = patchFn(before);
  if (after === before) {
    console.log(`[patch-deps] already patched or no-op: ${path}`);
    return;
  }
  writeFileSync(full, after, "utf8");
  console.log(`[patch-deps] patched: ${path}`);
}

// Work around esbuild bundling order issue where top-level MCP schemas call z.lazy()
// before zod classic ZodLazy is initialized in the bundled Worker. Init function names
// vary across builds (init_schemas2/3/4...), so we try a range.
const INIT_TRIES = `
        try { if (typeof init_core === "function") init_core(); } catch {}
        try { if (typeof init_core2 === "function") init_core2(); } catch {}
        try { if (typeof init_core3 === "function") init_core3(); } catch {}
        try { if (typeof init_core4 === "function") init_core4(); } catch {}
        try { if (typeof init_schemas === "function") init_schemas(); } catch {}
        try { if (typeof init_schemas2 === "function") init_schemas2(); } catch {}
        try { if (typeof init_schemas3 === "function") init_schemas3(); } catch {}
        try { if (typeof init_schemas4 === "function") init_schemas4(); } catch {}
        try { if (typeof init_schemas5 === "function") init_schemas5(); } catch {}
        try { if (typeof init_schemas6 === "function") init_schemas6(); } catch {}`;

const LAZY_JS_OLD = `export function lazy(getter) {
    return new ZodLazy({
        type: "lazy",
        getter: getter,
    });
}`;
const LAZY_JS_NEW = `export function lazy(getter) {
    let Ctor;
    try { if (typeof ZodLazy === "function") Ctor = ZodLazy; } catch {}
    if (!Ctor) try { Ctor = globalThis.__zod_classic_ZodLazy; } catch {}
    if (!Ctor) {${INIT_TRIES}
    }
    if (!Ctor) try { if (typeof ZodLazy === "function") Ctor = ZodLazy; } catch {}
    if (!Ctor) try { Ctor = globalThis.__zod_classic_ZodLazy; } catch {}
    if (!Ctor && typeof core.$ZodLazy === "function") Ctor = core.$ZodLazy;
    if (!Ctor) throw new Error("ZodLazy is unavailable during module init");
    return new Ctor({ type: "lazy", getter: getter });
}`;

const ZODLAZY_JS_OLD = `export const ZodLazy = /*@__PURE__*/ core.$constructor("ZodLazy", (inst, def) => {
    core.$ZodLazy.init(inst, def);
    ZodType.init(inst, def);
    inst._zod.processJSONSchema = (ctx, json, params) => processors.lazyProcessor(inst, ctx, json, params);
    inst.unwrap = () => inst._zod.def.getter();
});`;
const ZODLAZY_JS_NEW = `export const ZodLazy = /*@__PURE__*/ core.$constructor("ZodLazy", (inst, def) => {
    core.$ZodLazy.init(inst, def);
    ZodType.init(inst, def);
    inst._zod.processJSONSchema = (ctx, json, params) => processors.lazyProcessor(inst, ctx, json, params);
    inst.unwrap = () => inst._zod.def.getter();
});
try { globalThis.__zod_classic_ZodLazy = ZodLazy; } catch {}`;

const LAZY_CJS_OLD = `function lazy(getter) {
    return new exports.ZodLazy({
        type: "lazy",
        getter: getter,
    });
}`;
const LAZY_CJS_NEW = `function lazy(getter) {
    let Ctor = typeof exports.ZodLazy === "function" ? exports.ZodLazy : undefined;
    if (!Ctor) try { Ctor = globalThis.__zod_classic_ZodLazy; } catch {}
    if (!Ctor) {${INIT_TRIES}
    }
    if (!Ctor && typeof exports.ZodLazy === "function") Ctor = exports.ZodLazy;
    if (!Ctor) try { Ctor = globalThis.__zod_classic_ZodLazy; } catch {}
    if (!Ctor && typeof core.$ZodLazy === "function") Ctor = core.$ZodLazy;
    if (!Ctor) throw new Error("ZodLazy is unavailable during module init");
    return new Ctor({ type: "lazy", getter: getter });
}`;

const ZODLAZY_CJS_OLD = `exports.ZodLazy = core.$constructor("ZodLazy", (inst, def) => {
    core.$ZodLazy.init(inst, def);
    exports.ZodType.init(inst, def);
    inst._zod.processJSONSchema = (ctx, json, params) => processors.lazyProcessor(inst, ctx, json, params);
    inst.unwrap = () => inst._zod.def.getter();
});`;
const ZODLAZY_CJS_NEW = `exports.ZodLazy = core.$constructor("ZodLazy", (inst, def) => {
    core.$ZodLazy.init(inst, def);
    exports.ZodType.init(inst, def);
    inst._zod.processJSONSchema = (ctx, json, params) => processors.lazyProcessor(inst, ctx, json, params);
    inst.unwrap = () => inst._zod.def.getter();
});
try { globalThis.__zod_classic_ZodLazy = exports.ZodLazy; } catch {}`;

patchFile("node_modules/zod/v4/classic/schemas.js", (s) => {
  if (s.includes(LAZY_JS_OLD)) s = s.replace(LAZY_JS_OLD, LAZY_JS_NEW);
  if (s.includes(ZODLAZY_JS_OLD) && !s.includes("globalThis.__zod_classic_ZodLazy = ZodLazy")) {
    s = s.replace(ZODLAZY_JS_OLD, ZODLAZY_JS_NEW);
  }
  return s;
});

patchFile("node_modules/zod/v4/classic/schemas.cjs", (s) => {
  if (s.includes(LAZY_CJS_OLD)) s = s.replace(LAZY_CJS_OLD, LAZY_CJS_NEW);
  if (s.includes(ZODLAZY_CJS_OLD) && !s.includes("globalThis.__zod_classic_ZodLazy = exports.ZodLazy")) {
    s = s.replace(ZODLAZY_CJS_OLD, ZODLAZY_CJS_NEW);
  }
  return s;
});

console.log("[patch-deps] done");
