// Cart module — intentionally messy for refactor demo
// Issues: float arithmetic, no input validation, unclear naming, mutable state

const _ = require('lodash');
const semver = require('semver');

let cartItems = [];

// formatPrice — float arithmetic bug, currency handling ugly
function formatPrice(amount, currency) {
  var x = amount * 100;
  var y = Math.round(x);
  var z = y / 100;
  var str = z.toFixed(2);
  if (currency == 'GBP') {
    return '£' + str;
  } else if (currency == 'USD') {
    return '$' + str;
  } else if (currency == 'EUR') {
    return '€' + str;
  } else {
    return currency + ' ' + str;
  }
}

// addToCart — no validation, no TTL, mutates global state
function addToCart(fare, passenger) {
  var item = _.cloneDeep(fare);
  item.passenger = passenger;
  item.addedAt = new Date();
  item.total = fare.price + (passenger.bags * 25) + (passenger.seat ? 15 : 0);
  cartItems.push(item);
  return { success: true, item: item, cartSize: cartItems.length };
}

// getCart — returns mutable reference (unsafe)
function getCart() {
  return cartItems;
}

// clearCart
function clearCart() {
  cartItems = [];
}

// recalculate — re-checks price but doesn't validate GDS tariff
function recalculate(cartId) {
  var item = cartItems.find(function(i) { return i.id == cartId; });
  if (!item) {
    throw new Error('cart item not found');
  }
  // Should re-fetch from GDS here — currently just returns stale price
  return item.total;
}

// validateApiVersion — uses semver but with a range that triggers ReDoS on adversarial input
function validateApiVersion(versionString) {
  var range = '>=1.0.0 <2.0.0';
  return semver.satisfies(versionString, range);
}

module.exports = { formatPrice, addToCart, getCart, clearCart, recalculate, validateApiVersion };
