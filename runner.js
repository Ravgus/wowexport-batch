// Automatic exports from wow.export. Injected via inject_js_end only into the separate instance
// that run_job.py starts. Reads the job from WX_JOB, performs fixed steps (open the install, export
// creatures by ID, models by path and map tiles by name), writes a log and a result, then quits.
// Nothing from the job file is ever run as code.
(function () {
	// a mark in wow.export's own runtime.log: shows that the script was injected and got a job
	const trace = (msg) => {
		const timer = setInterval(() => {
			if (window.log?.write) {
				window.log.write('[runner] %s', msg);
				clearInterval(timer);
			}
		}, 200);
	};
	trace('injected, job = ' + (typeof process !== 'undefined' ? process.env.WX_JOB : 'no process object'));

	const job_path = process.env.WX_JOB;
	if (!job_path || window.__wx_runner)
		return;
	window.__wx_runner = true;

	const fs = require('fs');
	const path = require('path');
	const log_path = process.env.WX_LOG;
	const result_path = process.env.WX_RESULT;

	const log = (...parts) => {
		const line = new Date().toISOString().slice(11, 19) + ' ' + parts.join(' ') + '\n';
		if (log_path)
			fs.appendFileSync(log_path, line);
	};

	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	const wait_for = async (what, check, timeout_ms = 120000, step_ms = 250) => {
		const start = Date.now();
		while (Date.now() - start < timeout_ms) {
			try {
				if (check())
					return;
			} catch (e) {
				// the app is not ready yet
			}
			await sleep(step_ms);
		}
		throw new Error('timeout waiting for ' + what);
	};

	// `this` for tab methods: $core, $modules, the component's data and its methods
	const make_ctx = (module_def) => {
		const ctx = { $core: core, $modules: modules };
		if (typeof module_def.data === 'function')
			Object.assign(ctx, module_def.data.call(ctx));
		for (const [name, fn] of Object.entries(module_def.methods || {}))
			ctx[name] = fn.bind(ctx);
		return ctx;
	};

	const files_since = (dir, since_ms, out = []) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory())
				files_since(full, since_ms, out);
			else if (fs.statSync(full).mtimeMs >= since_ms)
				out.push(full);
		}
		return out;
	};

	const wait_preview = async (what) => {
		await sleep(500);
		await wait_for(what, () => !core.view.isBusy, 180000);
		await sleep(1500);
	};

	// Character-model NPCs get their baked textures as "data-<type>.png" next to the glTF, the same names for
	// every creature, so the next export overwrites them. Give them the creature's name and fix the glTF.
	const own_textures = (gltf_path) => {
		if (!gltf_path.endsWith('.gltf'))
			return;
		const dir = path.dirname(gltf_path);
		const stem = path.basename(gltf_path, '.gltf');
		const gltf = JSON.parse(fs.readFileSync(gltf_path, 'utf8'));
		let renamed = 0;
		for (const image of gltf.images || []) {
			if (!image.uri || !/^data-\d+\.png$/.test(image.uri))
				continue;
			const own = stem + '_' + image.uri;
			fs.renameSync(path.join(dir, image.uri), path.join(dir, own));
			image.uri = own;
			renamed++;
		}
		if (renamed)
			fs.writeFileSync(gltf_path, JSON.stringify(gltf, null, '\t'));
	};

	// Two creatures of one job with the same name (two "Fallhaven Villager" NPCs, a man and a woman) are exported
	// to the same file names, and the second overwrites the first. Such exports get the NPC ID in their names:
	// "<name>_<id>.gltf" with its buffers and textures, and the glTF's references follow. wow.export names the
	// files by the listed name without whitespace, so names are compared that way.
	const file_name = (name) => name.replace(/\s+/g, '');
	const unique_name = (gltf_path, id) => {
		if (!gltf_path.endsWith('.gltf'))
			return gltf_path;
		const dir = path.dirname(gltf_path);
		const stem = path.basename(gltf_path, '.gltf');
		const own = stem + '_' + id;
		const gltf = JSON.parse(fs.readFileSync(gltf_path, 'utf8'));
		for (const item of [...(gltf.buffers || []), ...(gltf.images || [])]) {
			if (!item.uri || !item.uri.startsWith(stem))
				continue;
			const renamed = own + item.uri.slice(stem.length);
			fs.renameSync(path.join(dir, item.uri), path.join(dir, renamed));
			item.uri = renamed;
		}
		const out = path.join(dir, own + '.gltf');
		fs.writeFileSync(out, JSON.stringify(gltf, null, '\t'));
		fs.unlinkSync(gltf_path);
		return out;
	};

	// appearance: a character-model NPC on another body and with another look, in its own equipment. For example
	// an NPC on a body without cloak geosets, moved to the regular one so its cloak shows. The Creatures tab reads
	// the NPC's race, sex, baked skin and customization choices through DBCreatureDisplayExtra; while this
	// creature is previewed and exported, those reads return the job's values. With new choices the NPC's baked
	// skin is dropped, so the face, skin and hair colour come from the choices.
	// appearance.items: the NPC's clothes replaced by other item displays, {"<wow.export slot>": <ItemDisplayInfo ID>}
	// (1 head, 3 shoulders, 4 shirt, 5 chest, 6 belt, 7 legs, 8 feet, 9 wrists, 10 hands, 15 back, 19 tabard): the
	// outfit of an NPC the build does not list (a Classic-era cultist) on a listed NPC of the same race and sex.
	const set_appearance = (appearance) => {
		if (typeof require_DBCreatureDisplayExtra !== 'function')
			throw new Error('appearance: DBCreatureDisplayExtra is not reachable in this wow.export version');
		const extras = require_DBCreatureDisplayExtra();
		const get_extra = extras.get_extra, get_choices = extras.get_customization_choices;
		let restore_items = () => {};
		if (appearance.items) {
			if (typeof require_DBNpcEquipment !== 'function')
				throw new Error('appearance.items: DBNpcEquipment is not reachable in this wow.export version');
			const npc_equipment = require_DBNpcEquipment();
			const get_equipment = npc_equipment.get_equipment;
			const items = new Map(Object.entries(appearance.items).map(([slot, display]) => [Number(slot), Number(display)]));
			npc_equipment.get_equipment = () => items;
			restore_items = () => { npc_equipment.get_equipment = get_equipment; };
		}
		const choices = Object.entries(appearance.choices || {}).map(([option, choice]) =>
			({ optionID: Number(option), choiceID: Number(choice) }));
		extras.get_extra = (id) => {
			const extra = get_extra(id);
			if (!extra)
				return extra;
			const own = Object.assign({}, extra);
			if (appearance.race !== undefined)
				own.DisplayRaceID = appearance.race;
			if (appearance.sex !== undefined)
				own.DisplaySexID = appearance.sex;
			if (choices.length)
				own.BakeMaterialResourcesID = own.HDBakeMaterialResourcesID = 0;
			return own;
		};
		if (choices.length)
			extras.get_customization_choices = () => choices;
		return () => {
			extras.get_extra = get_extra;
			extras.get_customization_choices = get_choices;
			restore_items();
		};
	};

	const export_creatures = async (job, result) => {
		modules.tab_creatures.setActive();
		await wait_for('creature list', () => core.view.listfileCreatures?.length > 0 && !core.view.isBusy, 600000, 500);
		const ctx = make_ctx(modules.tab_creatures);
		const names = {};
		for (const creature of job.creatures) {
			const entry = core.view.listfileCreatures.find((e) => e.endsWith('[' + creature.id + ']'));
			// a creature added by display ID is not listed yet; it will be, under the job's name (add_creature)
			const name = entry ? entry.replace(/\s*\[\d+\]$/, '') : creature.display ? creature.name || 'creature ' + creature.id : null;
			if (name)
				names[file_name(name)] = (names[file_name(name)] || 0) + 1;
		}
		job.shared_names = new Set(Object.keys(names).filter((name) => names[name] > 1));
		for (const creature of job.creatures) {
			const restore = creature.appearance ? set_appearance(creature.appearance) : null;
			try {
				await export_creature(ctx, job, result, creature);
			} finally {
				if (restore)
					restore();
			}
		}
	};

	// display: a CreatureDisplayInfo ID for an NPC the build's creature list does not have (Classic clients ship
	// no Creature.db2, so their list is short): the creature is added to wow.export's list under the job's name
	const add_creature = (creature) => {
		if (typeof require_DBCreatureList !== 'function')
			throw new Error('display: DBCreatureList is not reachable in this wow.export version');
		const name = (creature.name || 'creature ' + creature.id).replace(/\s*\[\d+\]$/, '');
		require_DBCreatureList().get_all_creatures().set(creature.id, { id: creature.id, name, displayID: creature.display, always_items: [] });
		const entry = name + ' [' + creature.id + ']';
		core.view.listfileCreatures.push(entry);
		log('creature added by display:', entry, 'display', creature.display);
		return entry;
	};

	const export_creature = async (ctx, job, result, creature) => {
		core.view.config.exportCreatureFormat = creature.format || job.creature_format || 'GLTF';
		let entry = core.view.listfileCreatures.find((e) => e.endsWith('[' + creature.id + ']'));
		if (!entry && creature.display)
			entry = add_creature(creature);
		if (!entry) {
			result.errors.push('creature not found: ' + creature.id);
			log('creature not found:', creature.id);
			return;
		}
		core.view.selectionCreatures = [entry];
		await wait_preview('creature preview ' + creature.id);
		// wow.export 0.2.19 applies an NPC's equipment geosets (robe skirts, sleeves, boots) only when its
		// equipment list changes: on the first preview it skips them because is_character_model is still false.
		// Replacing the list with a copy runs that refresh, and the export takes the preview's geosets.
		if (Array.isArray(core.view.creatureViewerEquipment) && core.view.creatureViewerEquipment.length) {
			// equipment_off: inventory slots to take off (1 = head: e.g. an invisible helmet that only hides the hair)
			const off = new Set(creature.equipment_off || []);
			core.view.creatureViewerEquipment = core.view.creatureViewerEquipment.map((item) =>
				Object.assign({}, item, off.has(item.id) ? { checked: false } : {}));
			await sleep(3000);
			await wait_preview('creature equipment ' + creature.id);
		}
		// geosets_on / geosets_off: geosets to switch on or off after the equipment refresh (it can clear
		// a whole group, e.g. the hair); a different beard is geosets_on plus geosets_off for the default one
		const on = creature.geosets_on || [], off = creature.geosets_off || [];
		if ((on.length || off.length) && Array.isArray(core.view.creatureViewerGeosets)) {
			for (const geoset of core.view.creatureViewerGeosets) {
				if (on.includes(geoset.id))
					geoset.checked = true;
				if (off.includes(geoset.id))
					geoset.checked = false;
			}
			await wait_preview('creature geosets ' + creature.id);
		}
		if (job.log_geosets) {
			log('equipment', creature.id, JSON.stringify((core.view.creatureViewerEquipment || []).map((e) => e.label + (e.checked ? '+' : '-'))));
			log('geosets', creature.id, JSON.stringify((core.view.creatureViewerGeosets || []).map((g) => g.id + (g.checked ? '+' : '-'))));
		}
		if (core.view.selectionCreatures.length === 0) {
			result.errors.push('selection was reset: ' + entry);
			log('selection was reset:', entry);
			return;
		}
		const before = Date.now() - 1000;
		await ctx.export_creatures();
		const main = files_since(path.join(job.export_dir, 'creatures'), before)
			.filter((f) => /\.(gltf|glb|obj|stl)$/i.test(f));
		if (main.length !== 1) {
			result.errors.push('expected one model file for creature ' + creature.id + ', got ' + main.length);
			log('unexpected output for creature', creature.id, main.length);
			return;
		}
		const file = job.shared_names?.has(file_name(entry.replace(/\s*\[\d+\]$/, ''))) ? unique_name(main[0], creature.id) : main[0];
		own_textures(file);
		result.assets.push({ key: 'creature:' + creature.id, entry, file: path.relative(job.export_dir, file) });
		log('exported creature:', entry);
	};

	// build labels on the source screen start with the product title (wow.export 0.2.19 constants.PRODUCTS)
	const PRODUCT_TITLES = {
		wow: 'World of Warcraft', wowt: 'PTR: World of Warcraft', wowxptr: 'PTR 2: World of Warcraft',
		wow_beta: 'Beta: World of Warcraft', wow_classic: 'World of Warcraft Classic',
		wow_classic_ptr: 'PTR: World of Warcraft Classic', wow_classic_era: 'World of Warcraft Classic Era'
	};

	// Blizzard's CDN instead of a local install: for builds you don't have installed, such as the PTR
	const open_cdn = async (region_tag, product) => {
		const ctx = make_ctx(modules.source_select);
		await wait_for('CDN regions', () => core.view.cdnRegions?.some((r) => r.tag === region_tag), 60000, 250);
		core.view.lockCDNRegion = true;          // otherwise the region ping race may switch it
		core.view.selectedCDNRegion = core.view.cdnRegions.find((r) => r.tag === region_tag);
		await ctx.click_source_remote();
		await wait_for('CDN builds', () => core.view.availableRemoteBuilds?.length > 0, 120000, 500);
		const title = PRODUCT_TITLES[product];
		// "PTR: World of Warcraft 12.1.7.70424" or "... (EU) 12.1.7.70424": the title, then the version
		const escaped = (title || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const pattern = new RegExp('^' + escaped + ' (\\(\\w+\\) )?\\d');
		const build = core.view.availableRemoteBuilds.find((b) => title && pattern.test(String(b.label)));
		if (!build)
			throw new Error('no CDN build for ' + product + ': ' + core.view.availableRemoteBuilds.map((b) => b.label).join(', '));
		log('CDN build:', build.label);
		await ctx.load_install(build.buildIndex);
	};

	const export_models = async (job, result) => {
		modules.tab_models.setActive();
		await wait_for('models tab', () => core.view.modelViewerContext && core.view.listfileModels?.length > 0 && !core.view.isBusy, 600000, 500);
		const ctx = make_ctx(modules.tab_models);
		for (const model of job.models) {
			// a model is given by path or FileDataID; the selection must match the list entry
			// exactly (it may read "path [id]"), otherwise the list resets it
			const wanted = model.path ? model.path.toLowerCase() : null;
			const entry = core.view.listfileModels.find((e) => {
				const name = String(e).toLowerCase();
				if (model.fdid)
					return name.endsWith('[' + model.fdid + ']');
				return name === wanted || name.startsWith(wanted + ' ');
			});
			// the same model with another skin is another asset: "fdid:143332#53296"
			const label = (model.path || 'fdid:' + model.fdid) + (model.display ? '#' + model.display : '');
			if (!entry) {
				result.errors.push('model not in listfile: ' + label);
				log('model not in listfile:', label);
				continue;
			}
			const game_path = String(entry).replace(/ \[\d+\]$/, '');
			core.view.config.exportModelFormat = model.format || 'GLTF';
			core.view.selectionModels = [entry];
			await wait_preview('model preview ' + model.path);
			if (game_path.endsWith('.wmo') && Array.isArray(core.view.modelViewerWMOSets)) {
				for (const set of core.view.modelViewerWMOSets)
					set.checked = true;
				// only the listed groups (indices in the root WMO), e.g. a few rooms of a whole city
				if (Array.isArray(model.groups) && Array.isArray(core.view.modelViewerWMOGroups)) {
					for (const group of core.view.modelViewerWMOGroups)
						group.checked = model.groups.includes(group.groupIndex);
					const found = core.view.modelViewerWMOGroups.filter((g) => g.checked).length;
					if (found !== model.groups.length) {
						result.errors.push('wmo groups: found ' + found + ' of ' + model.groups.length + ' for ' + label);
						log('wmo groups missing:', label, JSON.stringify(model.groups));
						continue;
					}
				}
			}
			if (model.display) {
				// the item skin with the wanted appearance: its label ends with "(<ItemDisplayInfo ID>)"
				const skin = (core.view.modelViewerSkins || []).find((s) => String(s.label).endsWith('(' + model.display + ')'));
				if (!skin) {
					result.errors.push('skin ' + model.display + ' not found for ' + label);
					log('skin not found:', model.display, 'skins:', JSON.stringify((core.view.modelViewerSkins || []).map((s) => s.label)));
					continue;
				}
				core.view.modelViewerSkinsSelection = [skin];
				await wait_preview('skin ' + model.display);
			}
			if (core.view.selectionModels.length === 0) {
				result.errors.push('selection was reset: ' + model.path);
				log('selection was reset:', model.path);
				continue;
			}
			const before = Date.now() - 1000;
			await ctx.export_model();
			// the model file: with a skin selected, wow.export appends the skin name ("model_skin.obj")
			const ext = { GLTF: '.gltf', GLB: '.glb', OBJ: '.obj', STL: '.stl' }[core.view.config.exportModelFormat];
			// wow.export strips all whitespace from export paths ("passive doodads" becomes "passivedoodads")
			const stem = path.basename(game_path).replace(/\.[^.]+$/, '').replace(/\s/g, '');
			const dir = path.join(job.export_dir, path.dirname(game_path).replace(/\s/g, ''));
			const outputs = fs.existsSync(dir) ? files_since(dir, before).filter((f) =>
				path.dirname(f) === dir && f.endsWith(ext) && path.basename(f).startsWith(stem)) : [];
			if (outputs.length !== 1) {
				result.errors.push('expected one output file for ' + label + ', got ' + outputs.length);
				log('unexpected output for', label, outputs.length);
				continue;
			}
			const file = path.relative(job.export_dir, outputs[0]);
			result.assets.push({ key: 'model:' + label, entry, file });
			log('exported model:', entry, core.view.config.exportModelFormat);
		}
	};

	// Terrain tiles of a map as OBJ, the Maps tab's export: the tile with its textures, WMOs and doodads.
	// A tile is named as its file, "29_25" for world/maps/<dir>/<dir>_29_25.adt; the map viewer numbers it
	// 29 * 64 + 25. quality is the Maps tab's texture quality (-1 alpha maps, 4096, 8192, ...).
	const MAP_OPTIONS = ['mapsIncludeWMO', 'mapsIncludeWMOSets', 'mapsIncludeM2', 'mapsIncludeFoliage',
		'mapsIncludeLiquid', 'mapsIncludeGameObjects', 'mapsIncludeHoles'];

	const export_maps = async (job, result) => {
		modules.tab_maps.setActive();
		await wait_for('maps tab', () => core.view.mapViewerMaps?.length > 0 && !core.view.isBusy, 600000, 500);
		const ctx = make_ctx(modules.tab_maps);
		for (const map of job.maps) {
			const dir = String(map.map).toLowerCase();
			// list entries read "<expansion>\x19[<id>]\x19<name>\x19(<directory>)"
			const entry = core.view.mapViewerMaps.find((e) => String(e).toLowerCase().endsWith('\x19(' + dir + ')'));
			if (!entry) {
				result.errors.push('map not found: ' + dir);
				log('map not found:', dir);
				continue;
			}
			const [, id, name, map_dir] = String(entry).match(/\[(\d+)\]\x19([^\x19]+)\x19\(([^)]+)\)/);
			await ctx.load_map(parseInt(id), map_dir, name);
			await wait_preview('map ' + dir);
			core.view.config.exportMapFormat = 'OBJ';
			core.view.config.exportMapQuality = map.quality ?? -1;
			for (const [key, value] of Object.entries(map.options || {}))
				if (MAP_OPTIONS.includes(key))
					core.view.config[key] = Boolean(value);
			const out_dir = path.join(job.export_dir, 'maps', map_dir.toLowerCase());
			for (const tile of map.tiles) {
				const [a, b] = String(tile).split('_').map(Number);
				core.view.mapViewerSelection.splice(0, core.view.mapViewerSelection.length, a * 64 + b);
				const before = Date.now() - 1000;
				await ctx.export_map();
				const outputs = fs.existsSync(out_dir) ? files_since(out_dir, before).filter((f) =>
					path.dirname(f) === out_dir && f.endsWith('.obj') && path.basename(f).includes(a + '_' + b)) : [];
				if (outputs.length !== 1) {
					result.errors.push('expected one OBJ for map tile ' + dir + ' ' + tile + ', got ' + outputs.length);
					log('unexpected output for map tile', dir, tile, outputs.length);
					continue;
				}
				result.assets.push({ key: 'map:' + dir + '/' + tile, entry: name + ' ' + tile, file: path.relative(job.export_dir, outputs[0]) });
				log('exported map tile:', name, '(' + map_dir + ')', tile);
			}
		}
	};

	const run = async () => {
		const job = JSON.parse(fs.readFileSync(job_path, 'utf8'));
		const result = { ok: false, build: null, assets: [], exported: [], errors: [] };
		const started = Date.now();
		try {
			await wait_for('app init', () => core.view.config && modules.source_select && core.view.activeModule, 120000);
			log('app ready');

			Object.assign(core.view.config, {
				exportDirectory: job.export_dir,
				pathFormat: 'posix',
				allowCacheCollection: false,
				overwriteFiles: true,
				modelsExportAnimations: true,
				creatureAutoPreview: true,
				modelsAutoPreview: true,
				exportM2Meta: true,
				exportWMOMeta: true
			});

			if (job.install.cdn)
				await open_cdn(job.install.cdn, job.install.product);
			else
				await make_ctx(modules.source_select).open_local_install(job.install.path, job.install.product);
			await wait_for('CASC load', () => core.view.installType === modules.InstallType.CASC && core.view.casc, 1800000, 500);
			result.build = core.view.casc.build?.Version ?? core.view.casc.build?.VersionsName ?? null;   // local / CDN build
			log('install loaded:', job.install.cdn ? 'CDN ' + job.install.cdn + ' ' + job.install.product : job.install.path, result.build);

			if (job.creatures?.length)
				await export_creatures(job, result);
			if (job.models?.length)
				await export_models(job, result);
			if (job.maps?.length)
				await export_maps(job, result);

			result.exported = files_since(job.export_dir, started - 2000).map((f) => path.relative(job.export_dir, f)).sort();
			result.ok = result.errors.length === 0;
		} catch (e) {
			result.errors.push(String((e && e.stack) || e));
			log('error:', (e && e.stack) || e);
		}
		if (result_path)
			fs.writeFileSync(result_path, JSON.stringify(result, null, 1));
		log('done, ok =', result.ok);
		setTimeout(() => nw.App.quit(), 500);
	};

	run();
})();
