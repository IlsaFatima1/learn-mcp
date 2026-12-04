import { z } from "zod";
// Force zod classic schema initialization early to avoid esbuild bundling order issues
// where top-level MCP schemas evaluate before zod constructors are assigned.
try { z.string(); z.number(); z.boolean(); z.object({}); z.array(z.string()); } catch {}