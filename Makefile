# flipi-sync — LearnHarness plugin. Run `make` for the list of commands.
# No build step: plugin/ is the package's dist/ as-is (plain JavaScript).

SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help
MAKEFLAGS += --no-print-directory

PLUGIN_ID := flipi-sync
VERSION   := $(shell node -p 'require("./plugin/manifest.json").version')
# LearnHarness learning-data folder. Linux default; on macOS use
#   make install LH_DATA="$$HOME/Library/Application Support/LearnHarness/data"
LH_DATA   ?= $(or $(XDG_CONFIG_HOME),$(HOME)/.config)/LearnHarness/data
TARGET    := $(LH_DATA)/plugins/$(PLUGIN_ID)

.PHONY: test
test: check ## Run syntax checks and unit tests
	node --test test/*.test.cjs

.PHONY: check
check: ## Syntax-check every plugin file and the manifest
	@for f in plugin/backend.cjs plugin/lib/*.cjs; do node --check "$$f"; done
	@node --experimental-default-type=module --check plugin/main.js
	@node -e 'const m=require("./plugin/manifest.json"); if (m.id!=="$(PLUGIN_ID)"||m.apiVersion!==1) throw new Error("bad manifest")'
	@echo "✓ syntax and manifest"

.PHONY: install
install: check ## Install into LearnHarness (keeps the plugin's data/); restart the app afterwards
	@[ -d "$(LH_DATA)/plugins" ] || { echo "✗ $(LH_DATA)/plugins not found — set LH_DATA"; exit 1; }
	@[ ! -L "$(TARGET)" ] && [ ! -L "$(TARGET)/dist" ] || { echo "✗ refusing symlinked target"; exit 1; }
	@mkdir -p "$(TARGET)"
	@rm -rf "$(TARGET)/dist.new" && cp -r plugin "$(TARGET)/dist.new"
	@if [ -d "$(TARGET)/dist" ]; then mv "$(TARGET)/dist" "$(TARGET)/dist.old"; fi
	@mv "$(TARGET)/dist.new" "$(TARGET)/dist" && rm -rf "$(TARGET)/dist.old"
	@echo "✓ installed $(PLUGIN_ID) $(VERSION) → $(TARGET)/dist"
	@echo "  Restart LearnHarness, then Settings → Community plugins → enable “Telegram Cards (flipi)”."

.PHONY: uninstall
uninstall: ## Remove the installed code (keeps data/ with settings and sync state)
	@rm -rf "$(TARGET)/dist" && echo "✓ removed $(TARGET)/dist (data/ kept)"

.PHONY: package
package: check ## Build $(PLUGIN_ID)-v$(VERSION).zip for a GitHub release
	@rm -rf build && mkdir -p build/$(PLUGIN_ID) && cp -r plugin build/$(PLUGIN_ID)/dist
	@cd build && zip -qr ../$(PLUGIN_ID)-v$(VERSION).zip $(PLUGIN_ID)
	@rm -rf build && sha256sum $(PLUGIN_ID)-v$(VERSION).zip

.PHONY: help
help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-10s\033[0m %s\n", $$1, $$2}'
