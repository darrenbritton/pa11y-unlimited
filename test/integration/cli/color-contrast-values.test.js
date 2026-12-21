/* eslint-disable no-invalid-this */
'use strict';

const assert = require('proclaim');
const runPa11yCli = require('../helper/pa11y-cli');

describe('CLI color contrast values (axe-only)', function() {
	before(async function() {
		this.pa11yResponse = await runPa11yCli(`${global.mockWebsiteAddress}/color-contrast-values`, {
			arguments: [
				'--runner', 'axe',
				'--reporter', 'json'
			]
		});
		this.contrastIssues = this.pa11yResponse.json.filter(({code}) => code === 'color-contrast');
	});

	it('reports the low-contrast paragraph as the only color-contrast error', function() {
		assert.deepEqual(
			this.contrastIssues.map(({type, selector}) => ({type,
				selector})),
			[
				{
					type: 'error',
					selector: '#low-contrast'
				}
			]
		);
	});

	it('carries the colours and ratios axe measured in `runnerExtras.colorContrast`', function() {
		const {colorContrast} = this.contrastIssues[0].runnerExtras;
		assert.deepEqual(Object.keys(colorContrast), [
			'fgColor',
			'bgColor',
			'contrastRatio',
			'requiredRatio'
		]);
		assert.strictEqual(colorContrast.fgColor.toLowerCase(), '#8a8a8a');
		assert.strictEqual(colorContrast.bgColor.toLowerCase(), '#ffffff');
		assert.isNumber(colorContrast.contrastRatio);
		assert.isTrue(
			Math.abs(colorContrast.contrastRatio - 3.45) <= 0.01,
			`contrastRatio ${colorContrast.contrastRatio} is not within 0.01 of 3.45`
		);
		assert.strictEqual(colorContrast.requiredRatio, 4.5);
	});

	it('adds `colorContrast` to no other issue', function() {
		const others = this.pa11yResponse.json.filter(({code}) => code !== 'color-contrast');
		for (const issue of others) {
			assert.isFalse('colorContrast' in issue.runnerExtras, issue.code);
		}
	});
});
