window.__ModuleLoader__.load({
	id: "@m-cpy/dsh-a2a-inbox",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		//#region src/client/dashboard.css.ts
		/**
		* dsh-a2a — dashboard stylesheet.
		*
		* The browser half is a compiled bundle (not a dynamic cordis plugin), so it
		* injects its own stylesheet the same way first-party DSH client UI packages
		* do: a single idempotent <style> tag, styled entirely with the product's
		* `--dsw-alias-*` design tokens (so light/dark themes and future token
		* changes apply automatically), plus `@media` queries for narrow windows.
		*
		* Class names are prefixed with `a2a-` to avoid collisions with product or
		* third-party styles.
		*/
		const DASHBOARD_CSS_ID = "@m-cpy/dsh-a2a-inbox/dashboard.css";
		const css = String.raw`
		/* ── layout ─────────────────────────────────────────────── */
		/*
		 * The settings drawer is a fixed-ish narrow column (~560px), unrelated to the
		 * browser viewport, so responsive rules key off the container width, not the
		 * viewport. .a2a-root is our own wrapper (the host's immediate parent is
		 * display:contents and can't be a query container), scoped as an inline-size
		 * container so the @container rules below react to the real panel width.
		 */
		.a2a-root { container-type: inline-size; container-name: a2a; display: flex; flex-direction: column; gap: 20px; }
		.a2a-section { display: flex; flex-direction: column; gap: 20px; transition: gap .2s ease; }
		.a2a-stack { display: flex; flex-direction: column; gap: 16px; }
		.a2a-crew { display: flex; flex-direction: column; gap: 10px; }
		.a2a-card-list { display: flex; flex-direction: column; gap: 8px; }
		.a2a-btn-row { display: flex; gap: 8px; margin-top: 2px; }
		.a2a-intro { color: var(--dsw-alias-label-secondary, #61666b); font-size: 13px; line-height: 1.6; margin: 0; }
		.a2a-h3 { margin: 0; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary, #0f1115); display: flex; align-items: center; gap: 8px; }
		.a2a-count { font-size: 12px; font-weight: 400; color: var(--dsw-alias-label-tertiary, #81858c); background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.1)); border-radius: 10px; padding: 1px 8px; }
		.a2a-empty { color: var(--dsw-alias-label-tertiary, #81858c); font-size: 13px; background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.06)); border-radius: 8px; padding: 12px 14px; }
		.a2a-hint { font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #81858c); line-height: 1.6; }
		.a2a-mono { font-family: var(--ds-font-family-code, "SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, Courier, "PingFang SC", "Microsoft YaHei"); }

		/* status / error / notice */
		.a2a-notice { padding: 8px 12px; border-radius: 8px; font-size: 13px; background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.08)); color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-error { color: var(--dsw-alias-state-error-primary, #d92d20); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d92d20) 9%, transparent); }

		/* state dot */
		.a2a-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-label-tertiary, #81858c); flex: none; }
		.a2a-dot[data-state='connected'] { background: var(--dsw-alias-state-success-primary, #12b76a); }
		.a2a-dot[data-state='reconnecting'] { background: var(--dsw-alias-state-warn-primary, #f79009); }
		.a2a-dot[data-state='disabled']   { background: var(--dsw-alias-state-warn-primary, #f79009); }

		/* ---- buttons ---- */
		.a2a-btn {
		  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
		  margin-right: 6px; padding: 4px 12px; font-size: 12px; line-height: 18px;
		  border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3));
		  background: transparent; color: var(--dsw-alias-label-primary, #0f1115);
		  cursor: pointer; transition: background .15s, border-color .15s, color .15s, opacity .15s;
		  flex: none; white-space: nowrap;
		}
		.a2a-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.08)); border-color: var(--dsw-alias-border-l3, rgba(127,127,127,.45)); }
		.a2a-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4a7dff); outline-offset: 1px; }
		.a2a-btn:disabled { opacity: .5; cursor: default; }
		.a2a-btn:last-child { margin-right: 0; }
		.a2a-btn-primary { background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4a7dff)); border-color: transparent; color: var(--dsw-alias-label-primary-foreground, #0f1115); }
		.a2a-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary, #4a7dff)); border-color: transparent; }

		/* ---- copy button ---- */
		.a2a-copy-btn {
		  flex: none; margin-left: 8px; padding: 2px 8px; font-size: 11px; line-height: 16px;
		  border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3));
		  background: transparent; color: var(--dsw-alias-label-tertiary, #81858c);
		  cursor: pointer; white-space: nowrap;
		  transition: color .15s, border-color .15s, background .15s;
		}
		.a2a-copy-btn:hover:not(:disabled) { color: var(--dsw-alias-label-primary, #0f1115); border-color: var(--dsw-alias-border-l3, rgba(127,127,127,.45)); background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.08)); }
		.a2a-copy-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4a7dff); outline-offset: 1px; }
		.a2a-copy-btn[data-copied='true'] { color: var(--dsw-alias-state-success-primary, #12b76a); border-color: var(--dsw-alias-state-success-primary, #12b76a); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #12b76a) 10%, transparent); }

		/* ---- meta rows (label + value + copy) ---- */
		.a2a-meta-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
		.a2a-meta-key { flex: none; font-size: 12px; color: var(--dsw-alias-label-secondary, #61666b); }
		.a2a-meta-row .a2a-mono { flex: 1; min-width: 0; word-break: break-all; }
		.a2a-meta-row .a2a-copy-btn { margin-left: auto; flex: none; }

		/* ---- tabs (underline, matching first-party settings pages) ---- */
		.a2a-tabs { display: flex; align-items: flex-end; gap: 22px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1)); margin-top: 2px; transition: gap .2s ease; }
		.a2a-tab {
		  position: relative; padding: 7px 1px 9px; font-size: 13px; line-height: 20px; font-weight: 400;
		  color: var(--dsw-alias-label-tertiary, #81858c); background: transparent; border: none;
		  cursor: pointer; transition: color .15s;
		}
		.a2a-tab:hover { color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-tab:focus-visible { outline: none; color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-tab[data-active='true'] { color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-tab[data-active='true']::after { content: ''; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; border-radius: 1px; background: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-tab-count { margin-left: 6px; font-size: 12px; color: var(--dsw-alias-label-tertiary, #81858c); }

		/* ---- inputs ---- */
		.a2a-field-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
		.a2a-field-row .a2a-input { flex: 1; min-width: 260px; }
		.a2a-input {
		  padding: 5px 10px; font-size: 13px; line-height: 20px; border-radius: 8px; min-width: 0;
		  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3));
		  background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06)); color: var(--dsw-alias-label-primary, #0f1115);
		  transition: border-color .15s, box-shadow .15s, background .15s;
		}
		.a2a-input::placeholder { color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-input:hover { border-color: var(--dsw-alias-border-l3, rgba(127,127,127,.45)); }
		.a2a-input:focus-visible { outline: none; border-color: var(--dsw-alias-brand-primary, #4a7dff); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dff) 20%, transparent); }

		/* ---- edit forms (serve identity + per-agent advanced) ---- */
		.a2a-form-row { display: flex; align-items: center; gap: 10px; }
		.a2a-form-row .a2a-input { flex: 1; min-width: 0; }
		.a2a-form-label { flex: none; font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-secondary, #61666b); min-width: 76px; }
		.a2a-check-row { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--dsw-alias-label-primary, #0f1115); cursor: pointer; }
		.a2a-check-row input { flex: none; }
		.a2a-adv { display: flex; flex-direction: column; gap: 10px; margin-top: 2px; padding: 12px; border-radius: 8px; background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06)); border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.12)); }

		/* skills editor */
		.a2a-skill-edit-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 2px; }
		.a2a-skill-edit-list { display: flex; flex-direction: column; gap: 10px; }
		.a2a-skill-edit-row { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: 8px; background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06)); border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.12)); }
		.a2a-skill-edit-grid { display: flex; gap: 6px; }
		.a2a-skill-edit-grid .a2a-input { flex: 1; min-width: 0; }
		.a2a-skill-edit-foot { display: flex; align-items: center; gap: 6px; }
		.a2a-skill-edit-foot .a2a-input { flex: 1; min-width: 0; }

		/* ---- panels & cards ---- */
		.a2a-panel {
		  display: flex; flex-direction: column; gap: 10px;
		  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.05));
		  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.12));
		  border-radius: 12px; padding: 14px 16px;
		}
		.a2a-panel-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #0f1115); }

		.a2a-card {
		  display: flex; flex-direction: column; gap: 8px;
		  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.05));
		  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.12));
		  border-radius: 12px; padding: 12px 14px;
		  transition: border-color .15s, background .15s;
		}
		.a2a-card:hover { border-color: var(--dsw-alias-border-l2, rgba(127,127,127,.3)); }
		.a2a-card-disabled { opacity: .72; }
		.a2a-card-header { display: flex; align-items: center; gap: 10px; cursor: pointer; user-select: none; flex-wrap: wrap; transition: gap .2s ease; }
		.a2a-card-chevron { font-size: 11px; color: var(--dsw-alias-label-tertiary, #81858c); width: 14px; display: inline-block; transition: transform .15s; flex: none; }
		.a2a-card-chevron[data-open='true'] { transform: rotate(90deg); }
		.a2a-card-title { font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-card-sub { font-size: 12px; color: var(--dsw-alias-label-tertiary, #81858c); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
		.a2a-card-url { font-size: 12px; color: var(--dsw-alias-label-tertiary, #81858c); word-break: break-all; }
		.a2a-card-ops { display: flex; align-items: center; gap: 4px; flex-shrink: 0; margin-left: auto; padding-left: 10px; transition: padding-left .2s ease, margin-left .2s ease; }

		.a2a-skills { display: flex; flex-direction: column; gap: 6px; background: var(--dsw-alias-bg-layer-1, rgba(0,0,0,.04)); border-radius: 8px; padding: 10px 12px; margin-top: 2px; }
		.a2a-skill-row { display: flex; flex-direction: column; gap: 2px; }
		.a2a-skill-name { display: flex; align-items: baseline; gap: 6px; font-size: 12.5px; font-weight: 600; font-family: var(--ds-font-family-code, "SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, Courier, "PingFang SC", "Microsoft YaHei"); color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-skill-tags { font-size: 11px; color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-skill-desc { font-size: 12px; color: var(--dsw-alias-label-secondary, #61666b); }
		.a2a-skill-none { font-size: 12px; color: var(--dsw-alias-label-tertiary, #81858c); }

		/* ---- badges ---- */
		.a2a-badge { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11.5px; line-height: 16px; }
		.a2a-badge-config { color: var(--dsw-alias-label-secondary, #61666b); background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12)); }
		.a2a-badge-runtime { color: var(--dsw-alias-brand-primary, #4a7dff); background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dff) 10%, transparent); }
		.a2a-badge-disabled { color: var(--dsw-alias-state-warn-primary, #b26a00); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 10%, transparent); }

		/* ---- add-agent preview ---- */
		.a2a-preview { display: flex; flex-direction: column; gap: 8px; background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.06)); border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.12)); border-radius: 8px; padding: 12px 14px; }
		.a2a-preview-head { display: flex; align-items: center; gap: 8px; }
		.a2a-preview-name { font-size: 15px; font-weight: 700; color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-preview-version { font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-preview-desc { font-size: 12.5px; color: var(--dsw-alias-label-secondary, #61666b); }
		.a2a-preview-meta { font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #81858c); }

		/* ---- serve tab ---- */
		.a2a-serve-head { display: flex; align-items: center; gap: 8px; }
		.a2a-serve-status { font-size: 12.5px; }
		.a2a-serve-status[data-on='true'] { color: var(--dsw-alias-state-success-primary, #12b76a); }
		.a2a-serve-status[data-on='false'] { color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-serve-ops { margin-left: auto; }
		.a2a-serve-meta { display: flex; flex-direction: column; gap: 6px; }
		.a2a-serve-name { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-serve-version { font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #81858c); margin-left: 8px; }
		.a2a-serve-desc { font-size: 12.5px; color: var(--dsw-alias-label-secondary, #61666b); }
		.a2a-serve-endpoint { font-size: 12px; color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-skill-list { display: flex; flex-direction: column; gap: 4px; font-size: 12.5px; color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-skill-list-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary, #61666b); }

		.a2a-note { font-size: 12px; color: var(--dsw-alias-label-secondary, #61666b); background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dff) 8%, transparent); border-radius: 6px; padding: 6px 10px; }
		.a2a-note-warn { color: var(--dsw-alias-state-warn-primary, #b26a00); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 8%, transparent); }

		.a2a-auth-row { display: flex; align-items: center; gap: 8px; }
		.a2a-auth { display: flex; flex-direction: column; gap: 6px; margin-top: 4px; }
		.a2a-auth-label { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-auth-state { font-size: 12px; }
		.a2a-auth-state[data-on='true'] { color: var(--dsw-alias-state-success-primary, #12b76a); }
		.a2a-auth-state[data-on='false'] { color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-auth-input-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
		.a2a-auth-input-row .a2a-input { flex: 1; min-width: 220px; }
		.a2a-cors-list { display: flex; flex-wrap: wrap; gap: 6px; }
		.a2a-cors-chip { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-family: var(--ds-font-family-code, ui-monospace, monospace); padding: 2px 6px 2px 8px; border-radius: var(--dsw-radius-sm, 6px); background: var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,0.05)); border: .5px solid var(--dsw-alias-border-l3, #d0d3d9); color: var(--dsw-alias-label-secondary, #4a4f57); }
		.a2a-cors-chip-x { border: none; background: none; cursor: pointer; font-size: 14px; line-height: 1; padding: 0 2px; color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-cors-chip-x:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary, #f04438); }
		.a2a-cors-chip-x:disabled { cursor: default; opacity: .4; }

		/* ---- inbound table ---- */
		.a2a-table-wrap { overflow-x: auto; border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.12)); border-radius: 10px; }
		.a2a-table { border-collapse: collapse; width: 100%; font-size: 13px; }
		.a2a-table th { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.18)); color: var(--dsw-alias-label-secondary, #61666b); font-weight: 600; white-space: nowrap; }
		.a2a-table td { padding: 8px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.1)); color: var(--dsw-alias-label-primary, #0f1115); vertical-align: top; font-size: 12.5px; }
		.a2a-table tr:last-child td { border-bottom: none; }
		.a2a-table tbody tr:hover td { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.06)); }
		.a2a-cell-mono { font-family: var(--ds-font-family-code, "SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, Courier, "PingFang SC", "Microsoft YaHei"); font-size: 12px; }

		/* ---- footer ---- */
		.a2a-footer { color: var(--dsw-alias-label-tertiary, #81858c); font-size: 12px; }

		/* ── responsive: keyed off the panel's own width via @container ──────────
		 * The settings drawer width is independent of the viewport, so these use
		 * container queries against .a2a-root (container-name: a2a). Transitions on
		 * the affected properties keep the reflow smooth as the panel is resized.
		 */
		/* The settings drawer sits around ~560px, so this (max-width:760px) band is
		 * effectively the *default* layout here — keep it to genuinely helpful reflow
		 * (tighter gaps, card header/ops that would otherwise overflow). Rules that
		 * force inputs/values onto their own line belong in the much-narrower band
		 * below, or they needlessly break "input + button" / "value + copy" onto two
		 * lines at a width that comfortably fits them on one. */
		@container a2a (max-width: 760px) {
		  .a2a-section { gap: 16px; }
		  /* Header stacks: title row on top, meta + ops flow below, left-aligned —
		     avoids the "orphan buttons pinned to the far right" look when wrapping. */
		  .a2a-card-header { flex-wrap: wrap; }
		  .a2a-card-sub { white-space: normal; }
		  .a2a-card-ops { margin-left: 0; width: 100%; justify-content: flex-start; padding-left: 0; }
		  .a2a-serve-ops { margin-left: auto; }
		}
		/* Only when the panel is genuinely narrow (< 440px) do inputs/values take a
		 * full line — at the normal ~560px width they stay inline with their button. */
		@container a2a (max-width: 440px) {
		  .a2a-field-row .a2a-input { min-width: 100%; }
		  .a2a-auth-input-row .a2a-input { min-width: 100%; }
		  .a2a-meta-row { flex-wrap: wrap; }
		  .a2a-meta-row .a2a-mono { flex-basis: 100%; }
		  .a2a-meta-row .a2a-copy-btn { margin-left: auto; }
		  .a2a-form-row { flex-wrap: wrap; gap: 4px; }
		  .a2a-form-row .a2a-input { min-width: 100%; }
		  .a2a-skill-edit-grid { flex-direction: column; }
		}
		/* inbound table → stacked cards below 640px (instead of horizontal squeeze) */
		@container a2a (max-width: 640px) {
		  .a2a-table-wrap { border: none; border-radius: 0; background: transparent; overflow-x: visible; }
		  .a2a-table, .a2a-table thead, .a2a-table tbody, .a2a-table tr, .a2a-table td { display: block; width: auto; }
		  .a2a-table thead { display: none; }
		  .a2a-table tbody { display: flex; flex-direction: column; gap: 8px; }
		  .a2a-table tr { border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.12)); border-radius: 10px; padding: 8px 12px; margin-bottom: 0; }
		  .a2a-table tr:hover td { background: transparent; }
		  .a2a-table td { border: none; padding: 3px 0; display: flex; justify-content: space-between; align-items: center; gap: 12px; font-size: 12.5px; }
		  .a2a-table td::before { content: attr(data-label); flex: none; color: var(--dsw-alias-label-secondary, #61666b); font-weight: 600; font-size: 12px; }
		  .a2a-table td:last-child { justify-content: flex-end; }
		}
		@container a2a (max-width: 560px) {
		  .a2a-tabs { gap: 14px; }
		  .a2a-card-header { gap: 8px; }
		}

		/* Graceful fallback: if @container isn't supported, key off the viewport so
		   the narrow layout still appears in a genuinely small window. */
		@supports not (container-type: inline-size) {
		  @media (max-width: 760px) {
		    .a2a-section { gap: 16px; }
		    .a2a-card-header { flex-wrap: wrap; }
		    .a2a-card-ops { margin-left: 0; width: 100%; justify-content: flex-start; padding-left: 0; }
		    .a2a-meta-row { flex-wrap: wrap; }
		    .a2a-meta-row .a2a-mono { flex-basis: 100%; }
		  }
		}

		/* ── 连接层 v1：一段关系一行 ───────────────────────────────────────────── */
		.a2a-pagelead { margin: 0 0 4px; font-size: 12px; line-height: 1.7; color: var(--dsw-alias-label-tertiary, #81858c); max-width: 78ch; }
		.a2a-panel-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
		.a2a-panel-sub { margin-top: 3px; font-size: 12px; color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-kv { display: flex; flex-direction: column; gap: 6px; }
		.a2a-kv-label { flex: none; width: 84px; font-size: 12px; color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-url-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
		/* Endpoints and card URLs are reference data, not body copy: 12px, muted, and
		   allowed to break anywhere (they are long and have no spaces). */
		.a2a-url-row .a2a-mono { flex: 1 1 auto; min-width: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary, #61666b); word-break: break-all; }
		.a2a-grow { flex: 1 1 auto; min-width: 0; }
		.a2a-cred-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
		.a2a-cred { padding: 2px 8px; border-radius: 6px; font-size: 11.5px; font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); color: var(--dsw-alias-label-secondary, #61666b); background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12)); }
		.a2a-cred-note { font-size: 11.5px; color: var(--dsw-alias-state-warn-primary, #b26a00); }
		.a2a-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
		.a2a-field-label { font-size: 12px; color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-field-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
		.a2a-form { display: flex; flex-direction: column; gap: 10px; padding-top: 8px; }
		.a2a-sec { display: flex; align-items: baseline; gap: 8px; }
		.a2a-sec-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-sec-count { font-size: 12px; color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-details { border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3)); border-radius: 10px; padding: 10px 14px; background: var(--dsw-alias-bg-layer-1, transparent); }
		.a2a-details > summary { cursor: pointer; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-details-body { display: flex; flex-direction: column; gap: 10px; padding-top: 10px; }
		.a2a-inbound-list { display: flex; flex-direction: column; gap: 6px; }
		.a2a-inbound-row { display: flex; align-items: center; gap: 10px; font-size: 12px; }
		.a2a-expand { display: flex; flex-direction: column; gap: 8px; padding-top: 8px; }
		.a2a-foot { font-size: 11.5px; color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-chev { cursor: pointer; width: 16px; text-align: center; color: var(--dsw-alias-label-tertiary, #81858c); }
		.a2a-card-name { font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary, #0f1115); }
		.a2a-badge-ok { color: var(--dsw-alias-state-success-primary, #1a7f37); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f37) 12%, transparent); }
		.a2a-badge-warn { color: var(--dsw-alias-state-warn-primary, #b26a00); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b26a00) 12%, transparent); }
		.a2a-btn-small { padding: 2px 8px; font-size: 11.5px; }
		.a2a-skill-edit { display: grid; grid-template-columns: 1fr 1.6fr auto; gap: 6px; align-items: center; }
		.a2a-seg-row { display: flex; gap: 6px; }
		.a2a-seg { padding: 4px 12px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3)); background: transparent; color: var(--dsw-alias-label-secondary, #61666b); font-size: 12px; cursor: pointer; }
		.a2a-seg:hover { color: var(--dsw-alias-label-primary, #0f1115); border-color: var(--dsw-alias-border-l3, rgba(127,127,127,.45)); }
		.a2a-seg[data-on='true'] { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12)); color: var(--dsw-alias-label-primary, #0f1115); border-color: var(--dsw-alias-label-primary, #0f1115); }

		`;
		let injected = false;
		/**
		* Idempotently inject the dashboard stylesheet into <head>. Returns a
		* disposer that removes the tag; safe to call repeatedly (a second call is a
		* no-op and returns a no-op disposer).
		*/
		function injectDashboardStyles() {
			if (typeof document === "undefined") return () => {};
			if (injected) return () => {};
			injected = true;
			if (document.querySelector(`style[data-plugin-css=${JSON.stringify("@m-cpy/dsh-a2a-inbox/dashboard.css")}]`)) return () => {};
			const tag = document.createElement("style");
			tag.dataset.plugin = "@m-cpy/dsh-a2a-inbox";
			tag.dataset.pluginCss = DASHBOARD_CSS_ID;
			tag.textContent = css;
			document.head.appendChild(tag);
			return () => {
				tag.remove();
				injected = false;
			};
		}
		//#endregion
		//#region src/client/page.ts
		/**
		* A2A 连接 —— 设置页（连接层 v1 的界面）。
		*
		* 页面按「一段关系」组织，而不是按入站/出站分家：
		*
		*   本端     我是谁、我在哪（对外服务）
		*   对端     一行 = 对方在哪 + 我们拿什么认它 + 它拿什么认我们
		*   添加对端 地址 → 读卡片 → 名字 → 密钥 → 保存
		*   兼容入口 只给「不认识的对端」用的匿名门票，不认身份
		*
		* 身份只由密钥决定；名字是本机路由键，所以卡片标题用本地名，对端自称只作副行。
		* 旧版把「入站」「出站」拆成两个 tab，正是这次要去掉的形状。
		*/
		async function fetchSnapshot$1() {
			const res = await fetch("/a2a/api", { headers: { accept: "application/json" } });
			if (!res.ok) throw new Error(`读取连接状态失败（HTTP ${res.status}）`);
			return await res.json();
		}
		async function postControl$1(action, target, payload) {
			return await (await fetch("/a2a/api", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					action,
					target,
					...payload
				})
			})).json();
		}
		/** 128-bit hex: what the 「生成」 button mints. */
		function mintSecret() {
			const bytes = /* @__PURE__ */ new Uint8Array(16);
			crypto.getRandomValues(bytes);
			return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
		}
		/**
		* Copy text, with a fallback for non-secure contexts.
		*
		* `navigator.clipboard` only exists on HTTPS or localhost; this panel is often
		* opened at `http://<lan-ip>:<port>`, where it is undefined. Without the fallback
		* the button looks dead — which is exactly how it was reported.
		*/
		async function copyText(text) {
			try {
				if (navigator.clipboard?.writeText) {
					await navigator.clipboard.writeText(text);
					return true;
				}
			} catch {}
			try {
				const ta = document.createElement("textarea");
				ta.value = text;
				ta.setAttribute("readonly", "");
				ta.style.position = "fixed";
				ta.style.opacity = "0";
				document.body.appendChild(ta);
				ta.select();
				const ok = document.execCommand("copy");
				ta.remove();
				return ok;
			} catch {
				return false;
			}
		}
		function rel(iso) {
			if (!iso) return "—";
			const t = new Date(iso).getTime();
			if (Number.isNaN(t)) return "—";
			const s = Math.max(0, Math.round((Date.now() - t) / 1e3));
			if (s < 90) return "刚刚";
			if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
			if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
			return new Date(t).toLocaleDateString();
		}
		function ConnectionPage(_props) {
			const [snap, setSnap] = (0, react.useState)(null);
			const [serve, setServe] = (0, react.useState)(null);
			const [error, setError] = (0, react.useState)(null);
			const [notice, setNotice] = (0, react.useState)(null);
			const [busy, setBusy] = (0, react.useState)(null);
			const [addUrl, setAddUrl] = (0, react.useState)("");
			const [addName, setAddName] = (0, react.useState)("");
			const [addMode, setAddMode] = (0, react.useState)("generate");
			const [addSecret, setAddSecret] = (0, react.useState)("");
			const [addToken, setAddToken] = (0, react.useState)("");
			const [discovering, setDiscovering] = (0, react.useState)(false);
			const [discovered, setDiscovered] = (0, react.useState)(null);
			const [editTarget, setEditTarget] = (0, react.useState)(null);
			const [draft, setDraft] = (0, react.useState)({
				timeoutMs: "",
				bearerToken: "",
				incomingToken: ""
			});
			const [expanded, setExpanded] = (0, react.useState)(/* @__PURE__ */ new Set());
			const [editServe, setEditServe] = (0, react.useState)(false);
			const [serveDraft, setServeDraft] = (0, react.useState)(emptyServeDraft());
			const [authInput, setAuthInput] = (0, react.useState)("");
			const [openCompat, setOpenCompat] = (0, react.useState)(false);
			const [openInbound, setOpenInbound] = (0, react.useState)(false);
			const refresh = async () => {
				try {
					setError(null);
					setSnap(await fetchSnapshot$1());
					const body = await postControl$1("server-status", "");
					if (body.ok && body.message) setServe(JSON.parse(body.message));
					else setServe(null);
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				}
			};
			(0, react.useEffect)(() => {
				refresh();
				const timer = setInterval(() => void refresh(), 3e3);
				return () => clearInterval(timer);
			}, []);
			const act = async (action, target, payload) => {
				setBusy(`${action}:${target}`);
				setNotice(null);
				try {
					const result = await postControl$1(action, target, payload);
					setNotice(`${result.ok ? "✓" : "✗"} ${result.message}`);
					return result;
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					setNotice(`✗ ${message}`);
					return {
						ok: false,
						message
					};
				} finally {
					setBusy(null);
					await refresh();
				}
			};
			const doDiscover = async () => {
				const url = addUrl.trim();
				if (!url) return;
				setDiscovering(true);
				setDiscovered(null);
				setNotice(null);
				try {
					const body = await postControl$1("discover-agent", "", { agentCardUrl: url });
					if (!body.ok || !body.message) {
						setNotice(`✗ ${body.message}`);
						return;
					}
					const card = JSON.parse(body.message);
					setDiscovered(card);
					if (addName.trim() === "") setAddName(card.name.trim());
				} catch (err) {
					setNotice(`✗ ${err instanceof Error ? err.message : String(err)}`);
				} finally {
					setDiscovering(false);
				}
			};
			const doSavePeer = async () => {
				const url = addUrl.trim();
				const name = (addName.trim() || discovered?.name.trim() || "").trim();
				const secret = (addMode === "generate" ? addSecret : addToken).trim();
				if (!url) {
					setNotice("✗ 先填对端的 Agent Card 地址");
					return;
				}
				if (!name) {
					setNotice("✗ 给它起一个本机名字（用于 a2a_send 寻址）");
					return;
				}
				if (!secret) {
					setNotice(addMode === "generate" ? "✗ 先点「生成」拿到密钥" : "✗ 先粘贴对方给你的密钥");
					return;
				}
				if ((await act("add-agent", name, {
					agentCardUrl: url,
					outgoingToken: secret,
					incomingToken: secret
				})).ok) {
					setAddUrl("");
					setAddName("");
					setAddSecret("");
					setAddToken("");
					setDiscovered(null);
				}
			};
			const copySecrets = async (a) => {
				const target = a.connectionId ?? a.id;
				try {
					const res = await postControl$1("peer-secrets", target);
					if (!res.ok) {
						setNotice(`✗ ${res.message}`);
						return;
					}
					const data = JSON.parse(res.message);
					const ok = await copyText(data.shared ? `${data.name} 的对端地址：${data.cardUrl}\n共用密钥：${data.outgoingToken}` : `${data.name} 的对端地址：${data.cardUrl}\n出站（我方出示）：${data.outgoingToken}\n入站（对端出示）：${data.incomingToken}`);
					setNotice(ok ? `✓ 已复制「${data.name}」的连接信息，发给对方即可` : "✗ 复制失败：浏览器不允许访问剪贴板");
				} catch (err) {
					setNotice(`✗ 复制失败：${err instanceof Error ? err.message : String(err)}`);
				}
			};
			const rotate = async (a, direction) => {
				const target = a.connectionId ?? a.id;
				const label = direction === "outgoing" ? "出站" : "入站";
				if (!window.confirm(`换掉「${a.name}」的${label}密钥？对方没同步前会认证失败。`)) return;
				const next = mintSecret();
				await act("update-agent", target, { ...direction === "outgoing" ? { outgoingToken: next } : { incomingToken: next } });
				setNotice(`✓ ${label}密钥已换（尾 ${next.slice(-4)}），把新值发给对方`);
			};
			const startEdit = (a) => {
				setDraft({
					timeoutMs: "",
					bearerToken: "",
					incomingToken: ""
				});
				setEditTarget(a.connectionId ?? a.id);
			};
			const saveEdit = async (a) => {
				const target = a.connectionId ?? a.id;
				await act("update-agent", target, {
					...draft.timeoutMs.trim() ? { timeoutMs: Number(draft.timeoutMs) } : {},
					...draft.bearerToken.trim() ? { outgoingToken: draft.bearerToken.trim() } : {},
					...draft.incomingToken.trim() ? { incomingToken: draft.incomingToken.trim() } : {}
				});
				setEditTarget(null);
			};
			const toggleExpand = (target) => {
				const next = new Set(expanded);
				if (next.has(target)) next.delete(target);
				else next.add(target);
				setExpanded(next);
			};
			const startServe = () => {
				setServeDraft(serve === null ? emptyServeDraft() : draftFromServe(serve));
				setEditServe(true);
			};
			const saveServe = async (also) => {
				const skills = serveDraft.skills.map((s) => ({
					name: s.name.trim(),
					description: s.description.trim()
				})).filter((s) => s.name !== "");
				await act("set-server-identity", "", {
					agentName: serveDraft.agentName.trim(),
					agentDescription: serveDraft.agentDescription.trim(),
					baseUrl: serveDraft.baseUrlMode === "manual" && serveDraft.baseUrl.trim() !== "" ? serveDraft.baseUrl.trim() : "",
					skills
				});
				if (also === "enable") await act("server-enable", "");
				setEditServe(false);
			};
			const peers = snap?.outbound ?? [];
			const inbound = snap?.inbound ?? [];
			return (0, react.createElement)("div", { className: "a2a-root" }, (0, react.createElement)("p", { className: "a2a-pagelead" }, "一行就是一段关系：对方在哪、我们拿什么认它、它拿什么认我们。身份只由密钥决定，名字只是本机的寻址键。"), error ? (0, react.createElement)("div", { className: "a2a-notice a2a-error" }, `✗ ${error}`) : null, notice ? (0, react.createElement)("div", { className: "a2a-notice" }, notice) : null, selfPanel({
				serve,
				busy,
				editing: editServe,
				draft: serveDraft,
				setDraft: setServeDraft,
				start: startServe,
				cancel: () => setEditServe(false),
				save: (also) => void saveServe(also),
				toggle: (on) => void act(on ? "server-enable" : "server-disable", "")
			}), (0, react.createElement)("div", { className: "a2a-crew" }, sec("对端", peers.length), peers.length === 0 ? emptyRow("还没有对端。在下面填对方的 Agent Card 地址，读一次卡片就能建连接。") : (0, react.createElement)("div", { className: "a2a-card-list" }, ...peers.map((a) => peerCard(a, {
				busy,
				open: expanded.has(a.connectionId ?? a.id),
				toggle: () => toggleExpand(a.connectionId ?? a.id),
				editing: editTarget === (a.connectionId ?? a.id),
				draft,
				setDraft,
				startEdit: () => startEdit(a),
				saveEdit: () => void saveEdit(a),
				cancelEdit: () => setEditTarget(null),
				copy: () => void copySecrets(a),
				rotate: (dir) => void rotate(a, dir),
				act: (action) => void act(action, a.connectionId ?? a.id)
			})))), addPeerPanel({
				url: addUrl,
				setUrl: setAddUrl,
				name: addName,
				setName: setAddName,
				mode: addMode,
				setMode: setAddMode,
				secret: addSecret,
				setSecret: setAddSecret,
				pasted: addToken,
				setPasted: setAddToken,
				discovering,
				discovered,
				busy: busy?.startsWith("add-agent:") ?? false,
				discover: () => void doDiscover(),
				save: () => void doSavePeer()
			}), compatPanel({
				serve,
				open: openCompat,
				setOpen: setOpenCompat,
				authInput,
				setAuthInput,
				busy,
				act: (action, payload) => void act(action, "", payload)
			}), inboundPanel({
				inbound,
				open: openInbound,
				setOpen: setOpenInbound
			}), (0, react.createElement)("div", { className: "a2a-foot" }, snap ? `快照 ${new Date(snap.at).toLocaleTimeString()} · 每 3 秒刷新` : "正在读取状态…"));
		}
		function emptyServeDraft() {
			return {
				agentName: "DSH",
				agentDescription: "基于 DeepSeek Harness 的 A2A Agent",
				baseUrlMode: "auto",
				baseUrl: "",
				skills: []
			};
		}
		function draftFromServe(serve) {
			const pinned = (serve.pinnedBaseUrl ?? "").trim();
			return {
				agentName: serve.agentName ?? "",
				agentDescription: serve.agentDescription ?? "",
				baseUrlMode: pinned !== "" ? "manual" : "auto",
				baseUrl: pinned !== "" ? pinned : serve.autoBaseUrl ?? serve.baseUrl ?? "",
				skills: (serve.skills ?? []).map((s) => ({
					name: s.name,
					description: s.description ?? ""
				}))
			};
		}
		function selfPanel(props) {
			const { serve, busy, editing, draft, setDraft } = props;
			const configured = serve !== null && (serve.agentName ?? "") !== "";
			const enabled = serve?.enabled === true;
			const probe = serve?.selfProbe;
			const probeBroken = probe !== void 0 && !probe.ok;
			const conflicts = serve?.credentialConflicts ?? [];
			return (0, react.createElement)("div", { className: "a2a-panel" }, (0, react.createElement)("div", { className: "a2a-panel-head" }, (0, react.createElement)("div", null, (0, react.createElement)("div", { className: "a2a-panel-title" }, "本端"), (0, react.createElement)("div", { className: "a2a-panel-sub" }, !configured ? "还没有发布对外服务" : `${serve?.agentName}${serve?.agentVersion ? ` v${serve.agentVersion}` : ""} · ${enabled ? "运行中" : "已下线"}`)), (0, react.createElement)("div", { className: "a2a-btn-row" }, enabled ? actionBtn("下线", false, () => props.toggle(false), busy === "server-disable:") : actionBtn("上线", true, () => props.toggle(true), busy === "server-enable:"), actionBtn(editing ? "收起" : configured ? "编辑" : "设置对外服务", false, () => editing ? props.cancel() : props.start(), false))), probeBroken ? (0, react.createElement)("div", { className: "a2a-notice a2a-error" }, `✗ 入站自检未通过：卡片返回 ${probe?.card ?? probe?.note ?? "无响应"}，RPC 返回 ${probe?.rpc ?? "无响应"}。有东西在我们之前应答了——对端会收到 401，而这次拒绝到不了入站账本。`, (0, react.createElement)("div", { className: "a2a-hint" }, "检查本机是否有登录门禁/反向代理挡在 A2A 路由前面，需放行 /.well-known/agent-card.json 与 /a2a。")) : null, conflicts.length > 0 ? (0, react.createElement)("div", { className: "a2a-notice a2a-error" }, `✗ 两段关系用了同一枚入站凭据：${conflicts.map((names) => names.join(" / ")).join("；")}。凭据指两个身份等于哪个都不算——带它的请求会被 401，直到其中一行换掉。`) : null, configured && !editing ? (0, react.createElement)("div", { className: "a2a-kv" }, kv("端点", serve?.endpoint ?? "—", true), kv("Agent Card", serve?.agentCardUrl ?? "—", true), kv("版本", serve?.agentVersion ? `v${serve.agentVersion}（跟随插件版本）` : "—"), enabled ? null : (0, react.createElement)("div", { className: "a2a-hint" }, "已下线：对端此刻连不进来。")) : null, configured || editing ? null : (0, react.createElement)("div", { className: "a2a-hint" }, "发布后，对端用上面的端点与 Agent Card 找到你。"), editing ? serveForm(draft, setDraft, props.save, props.cancel, busy, !configured, serve) : null);
		}
		function serveForm(draft, setDraft, save, cancel, busy, firstTime, status) {
			const set = (patch) => setDraft({
				...draft,
				...patch
			});
			const field = (label, key, placeholder) => (0, react.createElement)("label", { className: "a2a-field" }, (0, react.createElement)("span", { className: "a2a-field-label" }, label), (0, react.createElement)("input", {
				className: "a2a-input",
				placeholder,
				value: draft[key],
				onChange: (e) => set({ [key]: e.target.value })
			}));
			const seg = (label, on, onClick) => (0, react.createElement)("button", {
				type: "button",
				className: "a2a-seg",
				"data-on": on ? "true" : "false",
				onClick
			}, label);
			const autoUrl = (status?.autoBaseUrl ?? "").trim() || "跟随当前监听地址";
			return (0, react.createElement)("div", { className: "a2a-form" }, field("名称", "agentName", "对端看到的名字，如 DSH"), field("描述", "agentDescription", "一句话说明你能做什么"), (0, react.createElement)("div", { className: "a2a-kv" }, kv("版本", status?.agentVersion ? `v${status.agentVersion}（跟随插件版本）` : "跟随插件版本"), kv("端点路径", status?.endpointPath ?? "/a2a")), (0, react.createElement)("div", { className: "a2a-field" }, (0, react.createElement)("span", { className: "a2a-field-label" }, "对外地址"), (0, react.createElement)("div", { className: "a2a-seg-row" }, seg("自动推断", draft.baseUrlMode === "auto", () => set({ baseUrlMode: "auto" })), seg("手动指定", draft.baseUrlMode === "manual", () => set({ baseUrlMode: "manual" }))), draft.baseUrlMode === "auto" ? (0, react.createElement)("div", { className: "a2a-hint" }, `当前推断：${autoUrl}。换网卡或端口后自动跟着变。`) : (0, react.createElement)("input", {
				className: "a2a-input",
				placeholder: "https://agent.example.com（反代或固定域名）",
				value: draft.baseUrl,
				onChange: (e) => set({ baseUrl: e.target.value })
			}), draft.baseUrlMode === "manual" ? (0, react.createElement)("div", { className: "a2a-hint" }, "留空即回到自动推断。地址变了要同步告诉每个对端。") : null), (0, react.createElement)("div", { className: "a2a-form-label" }, "技能"), (0, react.createElement)("div", { className: "a2a-hint" }, "对端在卡片里能看到这些；只有名称和描述，id 由名称生成。"), ...draft.skills.map((s, i) => skillRow(s, (patch) => set({ skills: draft.skills.map((x, j) => j === i ? {
				...x,
				...patch
			} : x) }), () => set({ skills: draft.skills.filter((_, j) => j !== i) }))), actionBtn("+ 添加技能", false, () => set({ skills: [...draft.skills, {
				name: "",
				description: ""
			}] }), false), (0, react.createElement)("div", { className: "a2a-btn-row" }, actionBtn(firstTime ? "保存并上线" : "保存", true, () => save(firstTime ? "enable" : void 0), busy === "set-server-identity:"), actionBtn("取消", false, cancel, false)));
		}
		function skillRow(s, patch, remove) {
			return (0, react.createElement)("div", { className: "a2a-skill-edit" }, (0, react.createElement)("input", {
				className: "a2a-input",
				placeholder: "名称（对端看到的）",
				value: s.name,
				onChange: (e) => patch({ name: e.target.value })
			}), (0, react.createElement)("input", {
				className: "a2a-input",
				placeholder: "描述（一句话）",
				value: s.description,
				onChange: (e) => patch({ description: e.target.value })
			}), actionBtn("删", false, remove, false));
		}
		function peerCard(a, p) {
			const target = a.connectionId ?? a.id;
			const disabled = a.enabled === false;
			return (0, react.createElement)("div", { className: disabled ? "a2a-card a2a-card-disabled" : "a2a-card" }, (0, react.createElement)("div", { className: "a2a-card-header" }, (0, react.createElement)("span", {
				className: "a2a-chev",
				onClick: p.toggle,
				role: "button",
				"aria-expanded": String(p.open)
			}, p.open ? "▾" : "▸"), stateDot(disabled ? "disabled" : a.state), (0, react.createElement)("span", { className: "a2a-card-name" }, a.name), credBadge("出站", a.outgoingReady === true), credBadge("入站", a.incomingReady === true, a.incomingShared === true), disabled ? badge("disabled", "已禁用") : null, (0, react.createElement)("div", { className: "a2a-card-ops" }, disabled ? actionBtn("启用", true, () => p.act("enable-agent"), p.busy === `enable-agent:${target}`) : actionBtn("重连", false, () => p.act("reconnect-agent"), p.busy === `reconnect-agent:${target}`), actionBtn("设置", false, () => p.editing ? p.cancelEdit() : p.startEdit(), false), actionBtn("复制连接信息", false, p.copy, false), disabled ? null : actionBtn("禁用", false, () => p.act("disable-agent"), p.busy === `disable-agent:${target}`), actionBtn("删除", false, () => p.act("remove-agent"), p.busy === `remove-agent:${target}`))), (0, react.createElement)("div", { className: "a2a-card-sub" }, a.agentName && a.agentName !== a.name ? `对端自称 ${a.agentName} · ` : "", `最近活动 ${rel(a.lastSeen)}`, a.skillCount > 0 ? ` · ${a.skillCount} 技能` : ""), (0, react.createElement)("div", { className: "a2a-cred-row" }, (0, react.createElement)("span", { className: "a2a-cred" }, `出站 ${a.outgoingTail ?? "未配置"}`), (0, react.createElement)("span", { className: "a2a-cred" }, `入站 ${a.incomingTail ?? "未配置"}`), a.incomingShared === true ? (0, react.createElement)("span", { className: "a2a-cred-note" }, "共用一把：泄露等于两个方向都被冒充") : null), (0, react.createElement)("div", { className: "a2a-url-row" }, (0, react.createElement)("code", { className: "a2a-mono" }, a.agentCardUrl || "（没有地址：只能收，不能发）"), a.agentCardUrl ? (0, react.createElement)(CopyButton, {
				text: a.agentCardUrl,
				label: "复制"
			}) : null), p.open ? (0, react.createElement)("div", { className: "a2a-expand" }, (a.skills ?? []).length > 0 ? (0, react.createElement)("div", { className: "a2a-skill-list" }, ...(a.skills ?? []).map((s) => (0, react.createElement)("div", {
				key: s.id,
				className: "a2a-skill-row"
			}, `• ${s.name}${s.description ? ` — ${s.description}` : ""}`))) : (0, react.createElement)("div", { className: "a2a-hint" }, "对端没有声明技能。")) : null, p.editing ? peerForm(target, a, p) : null);
		}
		function peerForm(target, a, p) {
			const d = p.draft;
			const saving = p.busy === `update-agent:${target}`;
			return (0, react.createElement)("div", { className: "a2a-form" }, (0, react.createElement)("label", { className: "a2a-field" }, (0, react.createElement)("span", { className: "a2a-field-label" }, "超时 (ms)"), (0, react.createElement)("input", {
				className: "a2a-input",
				type: "number",
				placeholder: "留空用默认",
				value: d.timeoutMs,
				onChange: (e) => p.setDraft({
					...d,
					timeoutMs: e.target.value
				})
			})), (0, react.createElement)("div", { className: "a2a-field-grid" }, (0, react.createElement)("label", { className: "a2a-field" }, (0, react.createElement)("span", { className: "a2a-field-label" }, `出站凭据（当前 ${a.outgoingTail ?? "未配置"}）`), (0, react.createElement)("input", {
				className: "a2a-input",
				type: "password",
				placeholder: "输入新值则替换；留空不改",
				value: d.bearerToken,
				onChange: (e) => p.setDraft({
					...d,
					bearerToken: e.target.value
				})
			}), actionBtn("换一把", false, () => p.rotate("outgoing"), saving)), (0, react.createElement)("label", { className: "a2a-field" }, (0, react.createElement)("span", { className: "a2a-field-label" }, `入站凭据（当前 ${a.incomingTail ?? "未配置"}）`), (0, react.createElement)("input", {
				className: "a2a-input",
				type: "password",
				placeholder: "输入新值则替换；留空不改",
				value: d.incomingToken,
				onChange: (e) => p.setDraft({
					...d,
					incomingToken: e.target.value
				})
			}), actionBtn("换一把", false, () => p.rotate("incoming"), saving))), (0, react.createElement)("div", { className: "a2a-hint" }, "出站 = 我方出示给对方；入站 = 对方出示给我方。只改一个方向时，对方必须同步，否则会 401。"), (0, react.createElement)("div", { className: "a2a-btn-row" }, actionBtn("保存并重连", true, p.saveEdit, saving), actionBtn("取消", false, p.cancelEdit, false)));
		}
		function addPeerPanel(p) {
			return (0, react.createElement)("div", { className: "a2a-panel" }, (0, react.createElement)("div", { className: "a2a-panel-title" }, "添加对端"), (0, react.createElement)("div", { className: "a2a-hint" }, "填对方的 Agent Card 地址 → 读卡片 → 起一个本机名字 → 生成或粘贴密钥。两边都要填对方地址；这一端保存后，把「地址 + 密钥」发给对方。"), (0, react.createElement)("div", { className: "a2a-url-row" }, (0, react.createElement)("input", {
				className: "a2a-input a2a-grow",
				placeholder: "http://<对端>/…/.well-known/agent-card.json",
				value: p.url,
				onChange: (e) => p.setUrl(e.target.value)
			}), actionBtn("读卡片", false, p.discover, p.discovering || p.url.trim() === "")), p.discovered ? (0, react.createElement)("div", { className: "a2a-preview" }, (0, react.createElement)("div", { className: "a2a-preview-head" }, (0, react.createElement)("span", { className: "a2a-preview-name" }, p.discovered.name), p.discovered.version ? (0, react.createElement)("span", { className: "a2a-mono" }, `v${p.discovered.version}`) : null, stateDot("connected")), p.discovered.description ? (0, react.createElement)("div", { className: "a2a-hint" }, p.discovered.description) : null, (p.discovered.skills ?? []).length > 0 ? (0, react.createElement)("div", { className: "a2a-skill-list" }, ...(p.discovered.skills ?? []).map((s) => (0, react.createElement)("div", {
				key: s.id,
				className: "a2a-skill-row"
			}, `• ${s.name}`))) : null) : null, (0, react.createElement)("label", { className: "a2a-field" }, (0, react.createElement)("span", { className: "a2a-field-label" }, "本机名字（a2a_send 的寻址目标）"), (0, react.createElement)("input", {
				className: "a2a-input",
				placeholder: p.discovered ? p.discovered.name : "如 reviewer",
				value: p.name,
				onChange: (e) => p.setName(e.target.value)
			})), (0, react.createElement)("div", { className: "a2a-field-grid" }, (0, react.createElement)("label", { className: "a2a-field" }, (0, react.createElement)("span", { className: "a2a-field-label" }, "密钥"), (0, react.createElement)("select", {
				className: "a2a-input",
				value: p.mode,
				onChange: (e) => p.setMode(e.target.value === "paste" ? "paste" : "generate")
			}, (0, react.createElement)("option", { value: "generate" }, "我生成，交给对方"), (0, react.createElement)("option", { value: "paste" }, "对方已给我，粘贴"))), p.mode === "generate" ? (0, react.createElement)("label", { className: "a2a-field" }, (0, react.createElement)("span", { className: "a2a-field-label" }, "生成的密钥（保存后可再复制）"), (0, react.createElement)("div", { className: "a2a-url-row" }, (0, react.createElement)("input", {
				className: "a2a-input a2a-mono a2a-grow",
				readOnly: true,
				value: p.secret,
				placeholder: "点「生成」"
			}), actionBtn(p.secret ? "重新生成" : "生成", false, () => p.setSecret(mintSecret()), false), p.secret ? (0, react.createElement)(CopyButton, {
				text: p.secret,
				label: "复制"
			}) : null)) : (0, react.createElement)("label", { className: "a2a-field" }, (0, react.createElement)("span", { className: "a2a-field-label" }, "对方给的密钥"), (0, react.createElement)("input", {
				className: "a2a-input",
				type: "password",
				value: p.pasted,
				onChange: (e) => p.setPasted(e.target.value)
			}))), (0, react.createElement)("div", { className: "a2a-hint" }, "简单模式是一把密钥双向共用。要分开轮换，保存后在「设置」里分别填出站/入站。"), (0, react.createElement)("div", { className: "a2a-btn-row" }, actionBtn("保存连接", true, p.save, p.busy)));
		}
		function compatPanel(p) {
			const configured = p.serve?.authConfigured === true;
			return (0, react.createElement)("details", {
				className: "a2a-details",
				open: p.open,
				onToggle: (e) => p.setOpen(e.currentTarget.open)
			}, (0, react.createElement)("summary", null, "兼容入口（匿名）"), (0, react.createElement)("div", { className: "a2a-details-body" }, (0, react.createElement)("div", { className: "a2a-hint" }, "这是给「我们没登记过的客户端」用的共享门票：拿它进来只能记成匿名 peer——能进盒，没有地址，回不了。它不认身份，别拿它当对端凭据。"), (0, react.createElement)("div", { className: "a2a-url-row" }, (0, react.createElement)("input", {
				className: "a2a-input a2a-grow",
				type: "password",
				placeholder: configured ? "输入新值以替换" : "设置一枚共享 token（可选；用于未登记客户端）",
				value: p.authInput,
				onChange: (e) => p.setAuthInput(e.target.value)
			}), actionBtn("保存", true, () => {
				p.act("set-server-auth", { authToken: p.authInput.trim() });
				p.setAuthInput("");
			}, p.busy === "set-server-auth:" || !p.authInput.trim()), configured ? actionBtn("清除", false, () => {
				p.act("set-server-auth", { authToken: "" });
				p.setAuthInput("");
			}, p.busy === "set-server-auth:") : null), (0, react.createElement)("div", { className: "a2a-hint" }, configured ? "当前已启用共享 token（匿名入口）。明文存在 a2a.json。" : "共享 token 未启用。入站仍要求 per-peer Bearer；未配置任何入站凭据时请求一律 401。")));
		}
		function inboundPanel(p) {
			return (0, react.createElement)("details", {
				className: "a2a-details",
				open: p.open,
				onToggle: (e) => p.setOpen(e.currentTarget.open)
			}, (0, react.createElement)("summary", null, `入站活动（${p.inbound.length}）`), (0, react.createElement)("div", { className: "a2a-details-body" }, p.inbound.length === 0 ? (0, react.createElement)("div", { className: "a2a-hint" }, "最近没有对端调用本 DSH。") : (0, react.createElement)("div", { className: "a2a-inbound-list" }, ...p.inbound.map((row) => (0, react.createElement)("div", {
				className: "a2a-inbound-row",
				key: row.id
			}, stateDot(row.streaming ? "connected" : "idle"), (0, react.createElement)("span", { className: "a2a-grow" }, row.label), (0, react.createElement)("code", { className: "a2a-mono" }, row.source ?? "—"), (0, react.createElement)("span", { className: "a2a-hint" }, `任务 ${row.taskCount} · ${rel(row.lastSeen)}`))))));
		}
		function sec(title, count) {
			return (0, react.createElement)("div", { className: "a2a-sec" }, (0, react.createElement)("span", { className: "a2a-sec-title" }, title), (0, react.createElement)("span", { className: "a2a-sec-count" }, String(count)));
		}
		function emptyRow(text) {
			return (0, react.createElement)("div", { className: "a2a-empty" }, text);
		}
		function stateDot(state) {
			return (0, react.createElement)("span", {
				className: `a2a-dot a2a-dot-${state}`,
				"data-state": state
			});
		}
		function badge(kind, label) {
			return (0, react.createElement)("span", { className: `a2a-badge a2a-badge-${kind}` }, label);
		}
		function credBadge(direction, ready, shared = false) {
			return (0, react.createElement)("span", { className: ready ? "a2a-badge a2a-badge-ok" : "a2a-badge a2a-badge-warn" }, ready ? `${direction} ✓${shared ? " 共用" : ""}` : `${direction} 未配置`);
		}
		function actionBtn(label, primary, onClick, disabled) {
			return (0, react.createElement)("button", {
				type: "button",
				className: primary ? "a2a-btn a2a-btn-primary" : "a2a-btn",
				onClick,
				disabled
			}, label);
		}
		function CopyButton(props) {
			const [done, setDone] = (0, react.useState)("");
			return (0, react.createElement)("button", {
				type: "button",
				className: "a2a-btn a2a-btn-small",
				title: "复制到剪贴板",
				onClick: () => {
					copyText(props.text).then((ok) => {
						setDone(ok ? "ok" : "fail");
						setTimeout(() => setDone(""), 1400);
					});
				}
			}, done === "ok" ? "已复制" : done === "fail" ? "复制失败" : props.label ?? "复制");
		}
		function kv(label, value, copy = false) {
			return (0, react.createElement)("div", { className: "a2a-url-row" }, (0, react.createElement)("span", { className: "a2a-kv-label" }, label), (0, react.createElement)("code", { className: "a2a-mono a2a-grow" }, value), copy ? (0, react.createElement)(CopyButton, {
				text: value,
				label: "复制"
			}) : null);
		}
		//#endregion
		//#region src/client/index.ts
		/** Services this plugin needs from the client runtime. */
		const inject = ["slots"];
		function apply(ctx) {
			ctx.effect(() => {
				const dispose = injectDashboardStyles();
				return () => dispose();
			}, "dsh-a2a: dashboard styles");
			ctx.effect(() => ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "a2a",
				order: 90,
				label: () => "A2A 连接",
				inject: () => ({})
			}, ConnectionPage)), "dsh-a2a: settings section");
		}
		async function fetchSnapshot() {
			const res = await fetch("/a2a/api", { headers: { accept: "application/json" } });
			if (!res.ok) throw new Error(`GET /a2a/api → HTTP ${res.status}`);
			return await res.json();
		}
		async function postControl(action, target, payload) {
			return await (await fetch("/a2a/api", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					action,
					target,
					...payload
				})
			})).json();
		}
		//#endregion
		exports.DashboardSection = ConnectionPage;
		exports.apply = apply;
		exports.fetchSnapshot = fetchSnapshot;
		exports.inject = inject;
		exports.postControl = postControl;

		return module.exports;
	}
});
