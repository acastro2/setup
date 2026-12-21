import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "harness-sync",
		compatibilityDate: "2026-11-10",
		entrypoint: "src/index.ts",
		env: {
			ARCHIVE_MAX_ROWS: bindings.text(process.env.ARCHIVE_MAX_ROWS ?? "500000"),
			SYNC_TOKENS: bindings.secret(),
			READ_TOKENS: bindings.secret(),
			ARCHIVE: bindings.r2({
				name: "harness-sync-archive",
			}),
			LEDGER: bindings.durableObject({
				worker: "harness-sync",
				exportName: "LedgerDO",
			}),
		},
		exports: {
			LedgerDO: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
