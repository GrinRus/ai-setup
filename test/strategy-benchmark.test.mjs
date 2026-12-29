import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { fixtures, grade, plan } from '../scripts/eval/strategy-benchmark.mjs';

const loadFixture = async source => import(`data:text/javascript,${encodeURIComponent(source)}`);
const getFixture = id => fixtures.find(fixture => fixture.id === id);

test('fixture answers match values and boundary cases of the source programs', async () => {
  const inventory = getFixture('inventory');
  const stock = await loadFixture(inventory.files['stock.mjs']);
  const warehouses = await loadFixture(inventory.files['inventory-config.mjs']);
  assert.equal(inventory.workers[0].answer, `INV1=${warehouses.warehouses.south.code}`);
  assert.equal(inventory.workers[1].answer,
    `INV2=${[[-1, 5], [0, 5], [5, 5], [6, 5]].map(args => stock.stockStatus(...args)).join('|')}`);

  const shipping = getFixture('shipping');
  const shippingConfig = await loadFixture(shipping.files['shipping-config.mjs']);
  const shippingCharge = await loadFixture(shipping.files['shipping-charge.mjs']);
  assert.equal(shipping.workers[0].answer, `SHP1=${shippingConfig.carriers.find(row => row.service === 'express').cutoffHour}`);
  assert.equal(shipping.workers[1].answer,
    `SHP2=${[[0, false], [2, false], [2.1, false], [12, true], [4, true]].map(args => shippingCharge.shippingCharge(...args)).join('|')}`);

  const billing = getFixture('billing');
  const billingConfig = await loadFixture(billing.files['billing-config.mjs']);
  const credits = await loadFixture(billing.files['credits.mjs']);
  assert.equal(billing.workers[0].answer, `BIL1=${billingConfig.invoiceRules.overnight.rule}`);
  assert.equal(billing.workers[1].answer,
    `BIL2=${[[0, 0], [100, 30], [100, 100], [99, 120], [-1, 0]].map(args => credits.payableCents(...args)).join('|')}`);
});

test('each prompt identifies a distinct existing file and does not reveal the answer', () => {
  assert.equal(fixtures.length, 3);
  const allAnswers = [];
  for (const fixture of fixtures) {
    assert.deepEqual(fixture.workers.map(worker => worker.kind), ['lookup', 'analysis']);
    assert.notEqual(fixture.workers[0].file, fixture.workers[1].file);
    for (const worker of fixture.workers) {
      assert.equal(typeof fixture.files[worker.file], 'string');
      assert.ok(worker.prompt.includes(worker.file));
      assert.match(worker.prompt, /read tool/);
      assert.doesNotMatch(worker.prompt, /\r|\n/);
      assert.ok(!worker.prompt.includes(worker.answer));
      assert.match(worker.answer, /^[A-Z0-9]+=[A-Za-z0-9_|-]+$/);
      allAnswers.push(worker.answer);
    }
  }
  assert.equal(new Set(allAnswers).size, 6);
  assert.equal(new Set(allAnswers.map(answer => answer.split('=')[0])).size, 6);
});

test('Latin square compares every fixture and strategy with each ordering position balanced', () => {
  const strategies = ['balanced', 'baseline', 'economy'];
  assert.equal(plan.length, 9);
  assert.deepEqual([...new Set(plan.map(row => row.id))].sort(), fixtures.map(fixture => fixture.id).sort());
  for (const fixture of fixtures) {
    const group = plan.filter(row => row.id === fixture.id);
    assert.deepEqual(group.map(row => row.strategy).sort(), strategies);
  }
  for (let position = 0; position < 3; position++) {
    assert.deepEqual(fixtures.map((_, index) => plan[index * 3 + position].strategy).sort(), strategies);
  }
});

test('acceptance requires independent correct worker finals and both results in the coordinator final', () => {
  for (const fixture of fixtures) {
    const [lookup, analysis] = fixture.workers.map(worker => worker.answer);
    assert.deepEqual(grade(fixture, [lookup, analysis], `${lookup}\n${analysis}`),
      { workers: [true, true], coordinator: true, passed: true });
    assert.deepEqual(grade(fixture, [lookup, ''], `${lookup}\n${analysis}`),
      { workers: [true, false], coordinator: true, passed: false });
    assert.deepEqual(grade(fixture, [lookup, analysis], lookup),
      { workers: [true, true], coordinator: false, passed: false });
    assert.deepEqual(grade(fixture, [analysis, lookup], `${lookup}\n${analysis}`),
      { workers: [false, false], coordinator: true, passed: false });
    assert.equal(grade(fixture, [lookup, analysis], `Results: \`${lookup}\`; \`${analysis}\`.`).passed, true);
    assert.equal(grade(fixture, [lookup, analysis], `${lookup} ${analysis} ${lookup}`).passed, true);
    assert.equal(grade(fixture, [lookup, analysis], `${lookup} ${analysis} ${lookup.split('=')[0]}=WRONG`).passed, false);
    assert.equal(grade(fixture, [lookup + '-extra', analysis], `${lookup}\n${analysis}`).passed, false);
    assert.equal(grade(fixture, ['prefix' + lookup, analysis], `${lookup}\n${analysis}`).passed, false);
    assert.equal(grade(fixture, [lookup, analysis + '|extra'], `${lookup}\n${analysis}`).passed, false);
    assert.equal(grade(fixture, [fixture.workers[0].prompt, fixture.workers[1].prompt], `${lookup}\n${analysis}`).passed, false);
  }
  assert.equal(grade(getFixture('shipping'), ['SHP1=16.5', 'SHP2=invalid|free|fee|heavy|free'], 'SHP1=16 SHP2=invalid|free|fee|heavy|free').passed, false);
  assert.deepEqual(grade(null, null, null), { workers: [false, false], coordinator: false, passed: false });
  assert.deepEqual(grade(fixtures[0], ['only one'], null), { workers: [false, false], coordinator: false, passed: false });
});
