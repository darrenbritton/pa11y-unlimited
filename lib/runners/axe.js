'use strict';

const path = require('path');
const axePath = path.dirname(require.resolve('axe-core'));

/**
 * Axe's types
 * @typedef { import('axe-core') } Axe
 * @typedef { import('axe-core').Selector } AxeSelector
 * @typedef { import('axe-core').Rule } AxeRule
 * @typedef { import('axe-core').ImpactValue } AxeImpact
 * @typedef { import('axe-core').Result } AxeResult
 * @typedef { import('axe-core').RunOptions } AxeRunOptions
 * @typedef { import('axe-core').RunOnly } AxeRunOnly
 */

/**
 * @import { Pa11yConfiguration, Pa11yStandard, Pa11yLevel } from '../pa11y'
 */

const run = async (options, pa11y) => {

	/**
	 * @returns {Axe} Axe
	 */
	const getBrowserAxe = () => (window || global).axe;

	/**
	 * Get the proper context to pass to axe, according to the specified Pa11y options. It can be an
	 * HTML element or a CSS selector, ready to be used in `axe.run()`
	 * @param {Node | string} rootElement Root element
	 * @returns {Node | string} Axe context element
	 */
	function getAxeContext(rootElement) {
		return rootElement || window.document;
	}

	/**
	 * Create a configuration for `axe.run()` corresponding to Pa11y's current configuration
	 * @param {Pa11yConfiguration} options Pa11y's configuration
	 * @returns {AxeRunOptions} Axe configuration
	 */
	const getAxeOptions = ({standard, rules = [], ignore = []}) => ({
		rules: pa11yRulesToAxe(rules, ignore),
		...(standard && {
			runOnly: createAxeRunOnlyTags(standard)
		})
	});

	/**
	 * Convert an axe selector array to a selector string.
	 * @param {Array<string>} selectors - The selector parts.
	 * @returns {string} Selector string.
	 */
	const selectorToString = selectors => selectors.join(' ');

	const resolvedElements = new WeakMap();

	/**
	 * The element an axe node targets, looked up once per node.
	 * @param {object} node An axe result node
	 * @returns {Element | null | undefined} The element, or what the lookup returned when it can't be found
	 */
	const resolveNode = node => {
		if (!resolvedElements.has(node)) {
			const selector = node.target && selectorToString(node.target);
			resolvedElements.set(node, selector && window.document.querySelector(selector));
		}
		return resolvedElements.get(node);
	};

	/**
	 * Intrinsic url() background sizes by URL; a missing URL counts as painting everywhere.
	 * @type {Map<string, {width: number, height: number}>}
	 */
	const backgroundImageSizes = new Map();

	/**
	 * The URL of a single url() layer, or null for none, gradients or several layers.
	 * @param {string} backgroundImage Computed `background-image`
	 * @returns {string | null} The image URL
	 */
	const singleBackgroundUrl = backgroundImage => {
		const match = (backgroundImage || '').match(/^url\(\s*(['"]?)(.*)\1\s*\)$/);
		return match && match[2].indexOf('url(') === -1 ? match[2] : null;
	};

	/**
	 * Whether an image's reported size is its own. Chrome reports a 300x150 stand-in for an SVG
	 * without absolute `width` and `height`, so those are read to check; unreadable counts as unknown.
	 * @param {string} url The image URL
	 * @param {number} width Reported natural width
	 * @param {number} height Reported natural height
	 * @returns {Promise<boolean>} True when the reported size can be trusted
	 */
	const sizeIsIntrinsic = async (url, width, height) => {
		const looksSvg = (/^data:image\/svg/i).test(url) || (/\.svg$/i).test(url.split(/[?#]/)[0]);
		const couldBeStandIn = (width === 300 && height <= 150) || (height === 150 && width <= 300);
		if (!looksSvg && !couldBeStandIn) {
			return true;
		}
		// eslint-disable-next-line n/no-unsupported-features/node-builtins -- the page's fetch, not Node's
		const pageFetch = window.fetch && window.fetch.bind(window);
		if (typeof pageFetch !== 'function') {
			return false;
		}
		try {
			const text = await (await pageFetch(url)).text();
			const root = text.match(/<svg\b[^>]*>/i);
			if (!root) {
				return !looksSvg;
			}
			const absolute = name => (new RegExp(`\\s${name}\\s*=\\s*["']\\s*[\\d.]+(px)?\\s*["']`)).test(root[0]);
			return absolute('width') && absolute('height');
		} catch {
			return false;
		}
	};

	/**
	 * Load the intrinsic size of each single-layer url() background on the contrast text and its
	 * ancestors. Anything not loaded within the timeout stays unknown.
	 * @param {Array<object>} incomplete Axe's incomplete results
	 * @param {number} timeoutMs How long to wait for the images
	 * @returns {Promise<void>} Resolves once the sizes are known or the timeout passes
	 */
	const loadBackgroundImageSizes = async (incomplete, timeoutMs = 2000) => {
		if (typeof window.Image !== 'function') {
			return;
		}
		const urls = new Set();
		for (const issue of incomplete.filter(({id}) => id === 'color-contrast')) {
			for (const node of issue.nodes || []) {
				let anc = resolveNode(node);
				while (anc && anc.nodeType === 1) {
					const url = singleBackgroundUrl(window.getComputedStyle(anc).backgroundImage);
					if (url) {
						urls.add(url);
					}
					anc = anc.parentElement;
				}
			}
		}
		const loads = [...urls].map(async url => {
			const img = new window.Image();
			// The load event, not decode(): Chromium rejects decode() past 256 images at once.
			await new Promise((resolve, reject) => {
				img.onload = resolve;
				img.onerror = reject;
				img.src = url;
			});
			const width = img.naturalWidth;
			const height = img.naturalHeight;
			if (width > 0 && height > 0 && await sizeIsIntrinsic(url, width, height)) {
				backgroundImageSizes.set(url, {width,
					height});
			}
		});
		let timer;
		await Promise.race([
			Promise.allSettled(loads),
			new Promise(resolve => {
				timer = setTimeout(resolve, timeoutMs);
			})
		]);
		clearTimeout(timer);
	};

	/**
	 * A computed length in px, or 0 when it doesn't parse.
	 * @param {CSSStyleDeclaration} style Computed style
	 * @param {string} name Property name
	 * @returns {number} The length in px
	 */
	const cssPx = (style, name) => parseFloat(style[name]) || 0;

	/**
	 * Border plus padding on each side.
	 * @param {CSSStyleDeclaration} style Computed style
	 * @returns {Array<number>} The insets as [left, top, right, bottom]
	 */
	const contentInsets = style => [
		cssPx(style, 'borderLeftWidth') + cssPx(style, 'paddingLeft'),
		cssPx(style, 'borderTopWidth') + cssPx(style, 'paddingTop'),
		cssPx(style, 'borderRightWidth') + cssPx(style, 'paddingRight'),
		cssPx(style, 'borderBottomWidth') + cssPx(style, 'paddingBottom')
	];

	/**
	 * A px or % length against `basis`, or null for anything else (keywords, calc()).
	 * @param {string} value A single CSS length
	 * @param {number} basis What 100% resolves to
	 * @returns {number | null} The length in px
	 */
	const cssLength = (value, basis) => {
		if ((/^-?[\d.]+px$/).test(value)) {
			return parseFloat(value);
		}
		if ((/^-?[\d.]+%$/).test(value)) {
			return (parseFloat(value) / 100) * basis;
		}
		return null;
	};

	/**
	 * The background's repeat on each axis.
	 * @param {CSSStyleDeclaration} style Computed style
	 * @returns {Array<string>} The repeat as [x, y]
	 */
	const repeatAxes = style => {
		const words = (style.backgroundRepeat || 'repeat').trim().split(/\s+/);
		if (words.length === 2) {
			return words;
		}
		return {
			'repeat-x': ['repeat', 'no-repeat'],
			'repeat-y': ['no-repeat', 'repeat']
		}[words[0]] || [words[0], words[0]];
	};

	/**
	 * The box `background-origin` positions the image in, in viewport coordinates.
	 * @param {Element} el Element painting the background
	 * @param {CSSStyleDeclaration} style Its computed style
	 * @returns {{left: number, top: number, width: number, height: number}} The positioning area
	 */
	const originArea = (el, style) => {
		const border = el.getBoundingClientRect();
		const inset = {
			'border-box': [0, 0, 0, 0],
			'content-box': contentInsets(style)
		}[style.backgroundOrigin] ||
			['borderLeftWidth', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth'].map(name => cssPx(style, name));
		return {
			left: border.left + inset[0],
			top: border.top + inset[1],
			width: border.width - inset[0] - inset[2],
			height: border.height - inset[1] - inset[3]
		};
	};

	/**
	 * The size `background-size` draws the image at.
	 * @param {CSSStyleDeclaration} style Computed style
	 * @param {{width: number, height: number}} area The positioning area
	 * @param {{width: number, height: number}} natural The image's intrinsic size
	 * @returns {{width: number, height: number} | null} The drawn size, or null when it can't be worked out
	 */
	const drawnSize = (style, area, natural) => {
		const words = (style.backgroundSize || 'auto').trim().split(/\s+/);
		if (words[0] === 'cover' || words[0] === 'contain') {
			return null;
		}
		let width = words[0] === 'auto' ? null : cssLength(words[0], area.width);
		let height = (words[1] || 'auto') === 'auto' ? null : cssLength(words[1], area.height);
		if ((words[0] !== 'auto' && width === null) || (words[1] && words[1] !== 'auto' && height === null)) {
			return null;
		}
		if (width === null && height === null) {
			width = natural.width;
			height = natural.height;
		} else if (width === null) {
			width = height * (natural.width / natural.height);
		} else if (height === null) {
			height = width * (natural.height / natural.width);
		}
		return {width,
			height};
	};

	/**
	 * Whether a no-repeat url() background provably draws nowhere inside `target`. Anything it
	 * can't place counts as drawn: unknown size, cover/contain, calc(), fixed/local, transforms, root/body.
	 * @param {Element} el Element painting the background
	 * @param {CSSStyleDeclaration} style Its computed style
	 * @param {{left: number, top: number, right: number, bottom: number}} target Viewport rect to test
	 * @returns {boolean} True only when the image cannot be behind the target
	 */
	const backgroundImageMisses = (el, style, target) => {
		const url = singleBackgroundUrl(style.backgroundImage);
		const natural = url && backgroundImageSizes.get(url);
		const root = window.document.documentElement;
		if (!natural || (style.backgroundAttachment || 'scroll') !== 'scroll' || el === root || el === window.document.body) {
			return false;
		}
		for (let anc = el; anc && anc !== root; anc = anc.parentElement) {
			const ancStyle = window.getComputedStyle(anc);
			const scaled = [ancStyle.transform, ancStyle.scale, ancStyle.rotate]
				.some(value => value && value !== 'none') || (ancStyle.zoom && !['1', 'normal'].includes(ancStyle.zoom));
			if (scaled) {
				return false;
			}
		}
		const repeat = repeatAxes(style);
		if (repeat[0] !== 'no-repeat' && repeat[1] !== 'no-repeat') {
			return false;
		}

		const area = originArea(el, style);
		const size = drawnSize(style, area, natural);
		if (!size) {
			return false;
		}

		const positionWords = (style.backgroundPosition || '0% 0%').trim().split(/\s+/);
		if (positionWords.length !== 2) {
			return false;
		}
		const offsetX = cssLength(positionWords[0], area.width - size.width);
		const offsetY = cssLength(positionWords[1], area.height - size.height);
		if (offsetX === null || offsetY === null) {
			return false;
		}
		const left = area.left + offsetX;
		const top = area.top + offsetY;
		const missesX = repeat[0] === 'no-repeat' && (left + size.width <= target.left || left >= target.right);
		const missesY = repeat[1] === 'no-repeat' && (top + size.height <= target.top || top >= target.bottom);
		return missesX || missesY;
	};

	/**
	 * Map Pa11y's 'standard' to axe's 'runOnly'.
	 * @param {Pa11yStandard} pa11yStandard Provided Pa11y standard (upper bound)
	 * @returns {AxeRunOnly} Axe's `runOnly` value.
	 */
	const createAxeRunOnlyTags = pa11yStandard => ({
		type: 'tags',
		values: [
			'wcag2a',
			'wcag21a',
			...(pa11yStandard === 'WCAG2A' ? [] : [
				'wcag2aa',
				'wcag21aa'
			]),
			'best-practice'
		]
	});

	/**
	 * Map the Pa11y rules option to the axe rules option
	 * @param {Array<string>} rules List of Pa11y rules
	 * @param {Array<string>} ignore List of Pa11y rules to ignore
	 * @returns {object} Axe rules value
	 */
	const pa11yRulesToAxe = (rules, ignore) => {
		return Object.assign(
			{},
			...getBrowserAxe()
				.getRules()
				.map(({ruleId}) => ruleId.toLowerCase())
				.map(id => createAxeRule(id, rules, ignore))
				.filter(rule => rule)
		);
	};

	const createAxeRule = (axeId, pa11yRules, pa11yIgnore) => {
		if (pa11yRules.includes(axeId)) {
			return ({
				[axeId]: {
					enabled: true
				}
			});
		}
		if (pa11yIgnore.includes(axeId)) {
			return ({
				[axeId]: {
					enabled: false
				}
			});
		}
		return null;
	};

	const axeImpactToPa11yLevel = {
		critical: 'error',
		serious: 'error',
		moderate: 'warning',
		minor: 'notice'
	};

	const pa11yLevelSeverity = {
		error: 3,
		warning: 2,
		notice: 1
	};

	const isWithinMaxLevel = (level, maxLevel) => {
		return pa11yLevelSeverity[level] <= pa11yLevelSeverity[maxLevel];
	};

	/**
	 * Choose a Pa11y reporting level corresponding to an axe issue
	 * @param {AxeImpact} axeImpact Axe's reported impact level
	 * @param {boolean} issueNeedsReview Whether the issue needs further review
	 * @param {string} levelCapWhenNeedsReview Cap incomplete issue level: error, warning, notice
	 * @returns {Pa11yLevel} A Pa11y level
	 */
	const choosePa11yLevel = (axeImpact, issueNeedsReview, levelCapWhenNeedsReview) => {
		let level = axeImpactToPa11yLevel?.[axeImpact] ?? 'error';
		if (issueNeedsReview && levelCapWhenNeedsReview && !isWithinMaxLevel(
			level,
			levelCapWhenNeedsReview
		)) {
			level = levelCapWhenNeedsReview;
		}
		return level;
	};

	/**
	 * The axe rules whose issues carry their colour-contrast measurement in
	 * `runnerExtras.colorContrast`.
	 */
	const colorContrastRules = ['color-contrast', 'color-contrast-enhanced'];

	/**
	 * Read axe's `expectedContrastRatio` as a number. A finite number is taken as it is; a string
	 * such as "4.5:1" or "7" has an optional trailing ":1" removed and must convert whole, with
	 * strict `Number()` rather than `parseFloat()`, so "4.5abc" does not become 4.5.
	 * @param {*} value The check data's `expectedContrastRatio`
	 * @returns {number|undefined} The required ratio, or undefined when it does not parse
	 */
	const parseRequiredRatio = value => {
		if (typeof value === 'number') {
			return Number.isFinite(value) ? value : undefined;
		}
		if (typeof value !== 'string') {
			return undefined;
		}
		const text = value.trim().replace(/:1$/, '');
		const ratio = Number(text);
		return text !== '' && Number.isFinite(ratio) ? ratio : undefined;
	};

	/**
	 * The colour-contrast measurement axe reported for one node: the colours and measured ratio
	 * passed through as axe reported them, and the required ratio as a number. A missing value is
	 * left out, never set to null, and a node with no value at all gets nothing. Passes and other
	 * rules get nothing.
	 * @param {string} ruleId The axe rule id
	 * @param {object|null} dataCheck The node's check whose id is the rule id
	 * @param {boolean} isPass This axe result is from `passes`
	 * @returns {object|null} `{fgColor, bgColor, contrastRatio, requiredRatio}`, each optional,
	 *   or null
	 */
	const colorContrastValues = (ruleId, dataCheck, isPass) => {
		const data = !isPass && colorContrastRules.includes(ruleId) && dataCheck && dataCheck.data;
		if (!data) {
			return null;
		}
		const values = Object.fromEntries(Object.entries({
			fgColor: data.fgColor,
			bgColor: data.bgColor,
			contrastRatio: data.contrastRatio,
			requiredRatio: parseRequiredRatio(data.expectedContrastRatio)
		}).filter(([, value]) => value !== null && value !== undefined));
		return Object.keys(values).length ? values : null;
	};

	/**
	 * Process an axe issue.
	 * @param {AxeResult} axeIssue The axe issue
	 * @param {boolean} needsFurtherReview This axe issue is incomplete and may need review.
	 * @param {string} levelCapWhenNeedsReview Cap incomplete issue level: error, warning, notice
	 * @param {boolean} isPass This axe result is from `passes` (only with `includePasses`).
	 * @returns {object[]} List of processed issues
	 * @see https://github.com/dequelabs/axe-core/blob/develop/doc/API.md#results-object
	 */
	const processIssue = (
		{nodes, id, description, help, helpUrl, impact},
		needsFurtherReview = false,
		levelCapWhenNeedsReview,
		isPass = false
	) => {

		/**
		 * What axe recorded about a passing node, kept whole as the evidence of the pass: axe's
		 * own target and snippet, and every check axe ran on the node (`any`, `all` and `none`),
		 * each with all its fields: `id`, `impact`, `message`, `data` and `relatedNodes`.
		 * @param {object} node A node of an axe `passes` result
		 * @returns {object} The pass's axe evidence
		 */
		const passEvidence = ({target = null, html = null, any = [], all = [], none = []}) => ({
			// Kept for robustness: axe's own target and snippet still identify a node the pa11y
			// selector lookup can't reach, such as one inside a shadow root or an iframe, where the
			// pass's `selector` and `context` come back empty.
			axeTarget: target,
			axeHtml: html,
			axeChecks: {
				any,
				all,
				none
			}
		});

		// A colour-contrast violation or incomplete, whose nodes carry `colorContrast`.
		const contrastIssue = !isPass && colorContrastRules.includes(id);

		return (nodes.length ? nodes : nodesForNodelessIssue())
			.map(node => {
				const element = resolveNode(node);
				// Capture axe.data + cssFg + bbox (+ pseudo styles) on incompletes
				// so the post-audit resolver runs as pure compute. Pa11y otherwise strips axe.data.
				// Colour-contrast violations read the same check for their contrast values.
				const dataCheck = needsFurtherReview || contrastIssue ?
					[].concat(node.any || [], node.all || [], node.none || [])
						.find(check => check && check.id === id) || null :
					null;
				const colorContrast = colorContrastValues(id, dataCheck, isPass);
				let cssFg = null;
				let bgClip = null;
				let bgImage = null;
				let bgColor = null;
				let bgImageBehind = null;
				let bgMediaType = null;
				let bgMediaReady = null;
				// Tier 1 dynamic-content signal ('aria-busy' | 'lazy-attr'), else null.
				let bgDynamicSignal = null;
				// Stamped on every color-contrast item so a missing bgMediaType is unambiguous.
				// Bump when the detection algorithm changes.
				let bgDetectVersion = null;
				let bgImageSource = null;
				let bbox = null;
				let pseudoBefore = null;
				let pseudoAfter = null;
				let opacity = 1;
				let opacityAnimating = false;
				let placeholderColor = null;
				let placeholderOpacity = 1;
				if (needsFurtherReview && element) {
					try {
						const style = window.getComputedStyle(element);
						cssFg = (style && style.color) || null;
						// `background-clip: text` paints glyphs from the background while `color`
						// computes to transparent — capture it so the resolver doesn't mislabel
						// visible text as fully transparent.
						if (style) {
							const stdClip = style.backgroundClip;
							const webkitClip = style.webkitBackgroundClip ||
								(style.getPropertyValue && style.getPropertyValue('-webkit-background-clip'));
							bgClip = (stdClip === 'text' || webkitClip === 'text') ? 'text' : (stdClip || webkitClip || null);
							// Clipped text is painted from the background-image/colour — capture the
							// paint source so the resolver can measure real contrast.
							if (bgClip === 'text') {
								const img = style.backgroundImage;
								bgImage = (img && img !== 'none') ? img : null;
								bgColor = style.backgroundColor || null;
							}
						}
						const rect = element.getBoundingClientRect && element.getBoundingClientRect();
						if (rect) {
							bbox = {x: rect.x,
								y: rect.y,
								width: rect.width,
								height: rect.height};
						}
						// element/ancestor opacity fades the text below its CSS `color`.
						// Multiply up the chain so the resolver folds it into the fg alpha.
						// A running opacity animation/transition (or a will-change:opacity reveal caught
						// mid-fade) means this opacity — and the separately-taken screenshot — are a
						// transient frame, not the settled value; flag it so the resolver can abstain.
						const runningOpacityAnimation = anc => {
							if (typeof anc.getAnimations !== 'function') {
								return false;
							}
							try {
								return anc.getAnimations().some(animation => {
									if (animation.playState !== 'running') {
										return false;
									}
									if (animation.transitionProperty) {
										return animation.transitionProperty === 'opacity' || animation.transitionProperty === 'all';
									}
									const effect = animation.effect;
									return Boolean(effect && typeof effect.getKeyframes === 'function' &&
										effect.getKeyframes().some(frame => 'opacity' in frame));
								});
							} catch {
								return false;
							}
						};
						let ancestor = element;
						while (ancestor && ancestor.nodeType === 1) {
							const ancestorStyle = window.getComputedStyle(ancestor);
							const ancestorOpacity = ancestorStyle ? parseFloat(ancestorStyle.opacity) : NaN;
							if (Number.isFinite(ancestorOpacity)) {
								opacity *= ancestorOpacity;
							}
							if (id === 'color-contrast' && !opacityAnimating) {
								// JS rAF fades (e.g. Webflow IX2) leave no Animation object, but keep
								// will-change:opacity set while the value is still below its settled target.
								const willChange = ancestorStyle && ancestorStyle.willChange;
								const willChangeReveal = Boolean(willChange) && willChange.indexOf('opacity') !== -1 &&
									Number.isFinite(ancestorOpacity) && ancestorOpacity < 1;
								if (runningOpacityAnimation(ancestor) || willChangeReveal) {
									opacityAnimating = true;
								}
							}
							ancestor = ancestor.parentElement;
						}
						// an empty input/textarea paints only its ::placeholder; `color` styles the
						// unpainted typed value. Capture its colour (and its own opacity) as the foreground.
						if (id === 'color-contrast') {
							const tag = element.tagName;
							const showsPlaceholder =
								(tag === 'INPUT' || tag === 'TEXTAREA') && !element.value && Boolean(element.placeholder);
							if (showsPlaceholder) {
								const ph = window.getComputedStyle(element, '::placeholder');
								placeholderColor = (ph && ph.color) || null;
								const phOpacity = ph ? parseFloat(ph.opacity) : NaN;
								if (Number.isFinite(phOpacity)) {
									placeholderOpacity = phOpacity;
								}
							}
						}
						// Detect a raster/media background behind the text (img/video/canvas or url()),
						// stopping at the first opaque layer so deeper textures don't wrongly flag it.
						if (id === 'color-contrast') {
							bgDetectVersion = 'geom-2';
							const isOpaqueColor = style => {
								const bc = style && style.backgroundColor;
								if (!bc) {
									return false;
								}
								const match = bc.match(/rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*(?:,\s*([\d.]+))?\)/);
								return Boolean(match) && (match[1] === undefined || parseFloat(match[1]) >= 1);
							};
							// A gradient occludes only if every stop is fully opaque; a `transparent`
							// keyword or an rgba()/hsla() stop with alpha < 1 lets the layer behind through.
							const gradientIsOpaque = bi => {
								if (/\btransparent\b/.test(bi)) {
									return false;
								}
								const stops = bi.match(/rgba?\([^)]*\)|hsla?\([^)]*\)/g) || [];
								return !stops.some(stop => {
									// Alpha is the value after a slash, or the 4th comma component of rgba()/hsla();
									// rgb()/hsl() (3 components) are opaque - do not read the last channel as alpha.
									const match =
										stop.match(/\/\s*([\d.]+%?)\s*\)$/) ||
										stop.match(/^(?:rgba|hsla)\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*([\d.]+%?)\s*\)$/i);
									return match && parseFloat(match[1]) < (match[1].indexOf('%') === -1 ? 1 : 100);
								});
							};
							// 'image' = raster/media (flag + occludes), 'occlude' = solid colour or opaque
							// gradient (occludes, don't flag), 'continue' = see-through, keep looking deeper.
							// A no-repeat url() image drawn away from the text only counts for its colour.
							const classify = (style, el, target) => {
								const bi = style && style.backgroundImage;
								if (bi && bi !== 'none') {
									if (bi.indexOf('url(') !== -1) {
										if (target && backgroundImageMisses(el, style, target)) {
											return isOpaqueColor(style) ? 'occlude' : 'continue';
										}
										return 'image';
									}
									return gradientIsOpaque(bi) ? 'occlude' : 'continue';
								}
								return isOpaqueColor(style) ? 'occlude' : 'continue';
							};
							// Ancestor chain: nearest painted background wins. The geometry probe stops at the occluder.
							let occluder = null;
							// Content box (bullet images sit in padding), widened to where overflowing text renders.
							const textRect = bbox && (() => {
								const [insetLeft, insetTop, insetRight, insetBottom] = contentInsets(style);
								const box = {left: bbox.x + insetLeft,
									top: bbox.y + insetTop,
									right: bbox.x + bbox.width - insetRight,
									bottom: bbox.y + bbox.height - insetBottom};
								if (typeof window.document.createRange !== 'function') {
									return box;
								}
								const range = window.document.createRange();
								range.selectNodeContents(element);
								const rendered = range.getBoundingClientRect();
								if (!rendered || (rendered.width === 0 && rendered.height === 0)) {
									return box;
								}
								return {left: Math.min(box.left, rendered.left),
									top: Math.min(box.top, rendered.top),
									right: Math.max(box.right, rendered.right),
									bottom: Math.max(box.bottom, rendered.bottom)};
							})();
							for (let anc = element; anc && anc !== window.document.documentElement; anc = anc.parentElement) {
								const layer = classify(window.getComputedStyle(anc), anc, textRect);
								if (layer === 'image') {
									bgImageBehind = true;
									bgMediaType = 'image';
									bgImageSource = 'ancestor';
								}
								if (layer === 'occlude') {
									occluder = anc;
								}
								if (layer !== 'continue') {
									break;
								}
							}
							// Stacking: catch positioned img/video/canvas the ancestor walk misses (e.g. a
							// sibling video); video/canvas may be an unloaded frame at capture time.
							const mediaTypeForTag = tag =>
								({IMG: 'image',
									VIDEO: 'video',
									CANVAS: 'canvas'})[tag] || null;
							const rectCovers = (rect, x, y) =>
								Boolean(rect) && rect.width > 0 && rect.height > 0 && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
							const isRendered = el => {
								const style = window.getComputedStyle(el);
								return style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity || '1') > 0;
							};
							// Loaded state of the covering media (img complete / video readyState>=2 / else ready).
							const mediaReady = el => {
								if (el.tagName === 'IMG') {
									return Boolean(el.complete && el.naturalWidth > 0);
								}
								if (el.tagName === 'VIDEO') {
									return el.readyState >= 2;
								}
								return true;
							};
							// In-viewport hit-testing: walk the paint stack; the first opaque layer occludes.
							// Returns { type, el } (el null for a url() background) or null.
							const detectByStack = (x, y) => {
								const stack = window.document.elementsFromPoint(x, y) || [];
								for (const el of stack) {
									if (!(el === element || element.contains(el))) {
										const type = mediaTypeForTag(el.tagName);
										if (type) {
											if (isRendered(el)) {
												return {type,
													el};
											}
										} else {
											const layer = classify(window.getComputedStyle(el), el, {left: x,
												top: y,
												right: x,
												bottom: y});
											if (layer === 'image') {
												return {type: 'image',
													el: null};
											}
											if (layer === 'occlude') {
												return null;
											}
										}
									}
								}
								return null;
							};
							// Off-screen fallback: elementsFromPoint is viewport-only, so walk up from the text,
							// checking container media that covers the point, up to the clip or the occluder.
							const detectByGeometry = (x, y) => {
								if (occluder === element) {
									return null;
								}
								let anc = element.parentElement;
								let hops = 0;
								while (anc && hops < 12) {
									const media = anc.querySelectorAll('img, video, canvas');
									for (const node of media) {
										const usable = !(node === element || element.contains(node) || node.contains(element) || !isRendered(node));
										if (usable && rectCovers(node.getBoundingClientRect(), x, y)) {
											return {type: mediaTypeForTag(node.tagName),
												el: node};
										}
									}
									if (anc === window.document.body || anc === occluder) {
										break;
									}
									const {overflow} = window.getComputedStyle(anc);
									if (overflow && overflow !== 'visible') {
										break;
									}
									anc = anc.parentElement;
									hops += 1;
								}
								return null;
							};
							if (!bgImageBehind && bbox && bbox.width > 0 && bbox.height > 0) {
								const cy = bbox.y + (bbox.height / 2);
								const pts = [
									[bbox.x + (bbox.width / 2), cy],
									[bbox.x + (bbox.width * 0.25), cy],
									[bbox.x + (bbox.width * 0.75), cy]
								];
								const inViewport = (x, y) => x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight;
								for (const pt of pts) {
									const onScreen = inViewport(pt[0], pt[1]);
									const hit = onScreen ? detectByStack(pt[0], pt[1]) : detectByGeometry(pt[0], pt[1]);
									if (hit && hit.type) {
										bgImageBehind = true;
										bgMediaType = hit.type;
										bgImageSource = onScreen ? 'stack' : 'geometry';
										bgMediaReady = hit.el ? mediaReady(hit.el) : null;
										break;
									}
								}
							}
							// Tier 1: loading/deferred tells in the initial DOM (no scroll), only when no media was
							// pinned. Abstain so a skeleton crop cannot drive a false pass.
							if (!bgImageBehind) {
								// Aria-busy on the text or an ancestor: the ARIA standard for a loading/updating region.
								for (let anc = element; anc && anc !== window.document.documentElement; anc = anc.parentElement) {
									if (anc.getAttribute && anc.getAttribute('aria-busy') === 'true') {
										bgDynamicSignal = 'aria-busy';
										break;
									}
								}
								// A lazy-load placeholder covering the text (loading=lazy not loaded, or a
								// data-src/data-srcset marker whose real asset hasn't swapped in).
								if (!bgDynamicSignal && bbox && bbox.width > 0 && bbox.height > 0) {
									const dcx = bbox.x + (bbox.width / 2);
									const dcy = bbox.y + (bbox.height / 2);
									let anc = element.parentElement;
									let dhops = 0;
									while (anc && dhops < 12) {
										const selector = 'img[loading="lazy"], iframe[loading="lazy"], [data-src], [data-srcset], [data-bg], [data-background]';
										const lazies = anc.querySelectorAll(selector);
										for (const node of lazies) {
											const usable = !(node === element || element.contains(node) || node.contains(element) || !isRendered(node));
											const dpending = node.hasAttribute('data-src') || node.hasAttribute('data-srcset') || node.hasAttribute('data-bg') || node.hasAttribute('data-background') || (node.tagName === 'IMG' && !(node.complete && node.naturalWidth > 0));
											if (usable && dpending && rectCovers(node.getBoundingClientRect(), dcx, dcy)) {
												bgDynamicSignal = 'lazy-attr';
												break;
											}
										}
										if (bgDynamicSignal || anc === window.document.body) {
											break;
										}
										const doverflow = window.getComputedStyle(anc).overflow;
										if (doverflow && doverflow !== 'visible') {
											break;
										}
										anc = anc.parentElement;
										dhops += 1;
									}
								}
							}
							// Tier 2: unmarked media-slot skeleton — a solid full-tile placeholder behind the text
							// (bgGradient/bgImage incomplete) with no marking attribute; detect the shape.
							if (!bgImageBehind && !bgDynamicSignal && bbox && bbox.width > 0 && bbox.height > 0) {
								const mk2 = dataCheck && dataCheck.data && dataCheck.data.messageKey;
								if (mk2 === 'bgGradient' || mk2 === 'bgImage') {
									const scx = bbox.x + (bbox.width / 2);
									const scy = bbox.y + (bbox.height / 2);
									let shops = 0; let
										tile = null;
									for (let anc = element.parentElement; anc && shops < 12; anc = anc.parentElement, shops += 1) {
										const ts = window.getComputedStyle(anc);
										const positioned = ts.position === 'relative' || ts.position === 'absolute' || ts.position === 'fixed' || ts.position === 'sticky';
										if (ts.overflow && ts.overflow !== 'visible' && positioned) {
											tile = anc;
											break;
										}
										if (anc === window.document.body) {
											break;
										}
									}
									if (tile) {
										const tr = tile.getBoundingClientRect();
										const slots = tile.querySelectorAll('div, span, section, a, picture');
										for (const el of slots) {
											const skip = el === element || el.contains(element) || element.contains(el) || !isRendered(el);
											const slotStyle = skip ? null : window.getComputedStyle(el);
											const positioned = slotStyle && (slotStyle.position === 'absolute' || slotStyle.position === 'fixed');
											const rect = positioned ? el.getBoundingClientRect() : null;
											const bigEnough = rect && rect.width >= tr.width * 0.8 && rect.height >= tr.height * 0.8 && rectCovers(rect, scx, scy);
											const solid = bigEnough && (slotStyle.backgroundImage || 'none') === 'none' && (/^rgb\(/).test(slotStyle.backgroundColor || '');
											const empty = solid && !el.querySelector('img, video, canvas') && (el.textContent || '').trim().length === 0;
											if (empty) {
												bgDynamicSignal = 'empty-slot';
												break;
											}
										}
									}
								}
							}
							// An in-flight opacity animation on the text or an ancestor makes the captured
							// opacity a transient mid-fade frame — treat it like the other dynamic tells so
							// the resolver abstains rather than scoring the frame.
							if (!bgImageBehind && !bgDynamicSignal && opacityAnimating) {
								bgDynamicSignal = 'opacity-animation';
							}
						}
						const messageKey = dataCheck && dataCheck.data && dataCheck.data.messageKey;
						if (messageKey === 'pseudoContent') {
							// a pseudo carries its own opacity on top of the element-chain
							// `opacity` above (pseudos aren't in the parentElement walk) — capture it when < 1.
							const before = window.getComputedStyle(element, '::before');
							const beforeContent = (before && before.content) || null;
							if (beforeContent && beforeContent !== 'none' && beforeContent !== '""' && beforeContent !== '\'\'') {
								const beforeOpacity = before ? parseFloat(before.opacity) : NaN;
								pseudoBefore = {color: (before && before.color) || null,
									content: beforeContent,
									...(Number.isFinite(beforeOpacity) && beforeOpacity < 1 && {opacity: beforeOpacity})};
							}
							const after = window.getComputedStyle(element, '::after');
							const afterContent = (after && after.content) || null;
							if (afterContent && afterContent !== 'none' && afterContent !== '""' && afterContent !== '\'\'') {
								const afterOpacity = after ? parseFloat(after.opacity) : NaN;
								pseudoAfter = {color: (after && after.color) || null,
									content: afterContent,
									...(Number.isFinite(afterOpacity) && afterOpacity < 1 && {opacity: afterOpacity})};
							}
						}
					} catch {
						// Tolerate DOM read failures — leave nulls
					}
				}
				return {
					element,
					code: id,
					// A pass is never mapped through choosePa11yLevel: the rule-level `impact` on a
					// `passes` entry is null or borrowed from that rule's failures on other nodes.
					type: isPass ?
						'pass' :
						choosePa11yLevel(impact, needsFurtherReview, levelCapWhenNeedsReview),
					message: `${help} (${helpUrl})`,
					runnerExtras: {
						description,
						// A pass reports its node's own impact (null when passing), not the
						// borrowed rule-level one.
						impact: isPass ? (node.impact ?? null) : impact,
						needsFurtherReview,
						help,
						helpUrl,
						...(isPass && {
							isPass: true,
							...passEvidence(node)
						}),
						...(needsFurtherReview && {
							axeData: (dataCheck && dataCheck.data) || null,
							axeRelatedNodes: ((dataCheck && dataCheck.relatedNodes) || []).map(rn => ({
								target: rn.target,
								html: rn.html
							})),
							cssFg,
							...(placeholderColor && {placeholderColor}),
							...(placeholderOpacity < 1 && {placeholderOpacity}),
							bgClip,
							...(bgImage && {bgImage}),
							...(bgColor && {bgColor}),
							...(bgImageBehind && {bgImageBehind: true}),
							...(bgMediaType && {bgMediaType}),
							...(bgImageSource && {bgImageSource}),
							...(bgMediaReady !== null && {bgMediaReady}),
							...(bgDynamicSignal && {bgDynamicSignal}),
							...(bgDetectVersion && {bgDetectVersion}),
							bbox,
							...(opacity < 1 && {opacity}),
							...(pseudoBefore && {pseudoBefore}),
							...(pseudoAfter && {pseudoAfter})
						}),
						...(colorContrast && {colorContrast})
					}
				};
			});
	};

	const nodesForNodelessIssue = () => [{
		target: null
	}];

	/**
	 * Run axe on the page
	 * @param {Pa11yConfiguration} options Pa11y's configuration
	 * @returns {Promise<Array<Pa11yResult>>} A promise of axe issues translated for Pa11y
	 */
	async function runAxeCore({
		standard,
		rules,
		ignore,
		rootElement,
		levelCapWhenNeedsReview,
		includePasses
	}) {

		/**
		 * The run-level parts of axe's results, reported with passes as the record of how the page
		 * was tested: the engine and runner, the browser environment, when the run happened, the
		 * options it ran with, and the rules that found nothing on the page to check.
		 * @param {object} axeResults The results of `axe.run()`
		 * @returns {object} The axe run details
		 */
		const runDetails = ({
			testEngine,
			testRunner,
			testEnvironment,
			timestamp,
			url,
			toolOptions,
			inapplicable = []
		}) => ({
			testEngine,
			testRunner,
			testEnvironment,
			timestamp,
			url,
			toolOptions,
			inapplicable
		});

		const axeResults = await getBrowserAxe()
			.run(
				getAxeContext(rootElement),
				getAxeOptions({
					standard,
					rules,
					ignore
				})
			);
		const {
			violations = [],
			incomplete = [],
			passes = []
		} = axeResults;
		pa11y.runnerVersions.axe = getBrowserAxe().version;
		await loadBackgroundImageSizes(incomplete);
		if (includePasses) {
			pa11y.runnerDetails.axe = runDetails(axeResults);
		}

		return [
			...violations.flatMap(issue => processIssue(issue, false, levelCapWhenNeedsReview)),
			...incomplete.flatMap(issue => processIssue(issue, true, levelCapWhenNeedsReview)),
			// Passes are opt-in. needsFurtherReview is false, so no needs-review DOM capture runs.
			...(includePasses ?
				passes.flatMap(issue => processIssue(issue, false, levelCapWhenNeedsReview, true)) :
				[])
		];
	}

	return await runAxeCore(options);
};

/**
 * Pa11y runner for axe.
 * @type {import('../pa11y').Pa11yRunner}
 * @see https://www.deque.com/axe/core-documentation/api-documentation/
 */
const runner = {
	run,
	scripts: [`${axePath}/axe.min.js`],
	supports: '^9.0.0 || ^9.0.0-alpha || ^9.0.0-beta'
};

/**
 * Export for CommonJS.
 * For browsers, runners are currently stringified and inserted directly.
 */
module.exports = runner;
