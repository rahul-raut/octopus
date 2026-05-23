// Minimal test runner for CI demo — outputs JUnit-compatible exit codes
const assert = require('assert');
const { formatPrice, addToCart, getCart, clearCart, validateApiVersion } = require('./cart');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    ${err.message}`);
    failed++;
  }
}

console.log('\nSkyRoute Cart Tests\n');

test('formatPrice: GBP formats correctly', () => {
  assert.strictEqual(formatPrice(234.99, 'GBP'), '£234.99');
});

test('formatPrice: USD formats correctly', () => {
  assert.strictEqual(formatPrice(100, 'USD'), '$100.00');
});

test('formatPrice: unknown currency falls back', () => {
  assert.ok(formatPrice(50, 'JPY').includes('50'));
});

test('addToCart: adds item to cart', () => {
  clearCart();
  const result = addToCart(
    { price: 189.50, currency: 'GBP', flightNumber: 'SK205' },
    { name: 'Alice', bags: 1, seat: false }
  );
  assert.ok(result.success);
  assert.strictEqual(result.cartSize, 1);
});

test('addToCart: calculates total with bags', () => {
  clearCart();
  const result = addToCart(
    { price: 100, currency: 'GBP', flightNumber: 'SK101' },
    { name: 'Bob', bags: 2, seat: true }
  );
  // 100 + (2 * 25) + 15 = 165
  assert.strictEqual(result.item.total, 165);
});

test('getCart: returns items', () => {
  assert.ok(Array.isArray(getCart()));
});

test('validateApiVersion: accepts valid version', () => {
  assert.ok(validateApiVersion('1.5.0'));
});

test('validateApiVersion: rejects out-of-range version', () => {
  assert.ok(!validateApiVersion('2.0.0'));
});

console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
