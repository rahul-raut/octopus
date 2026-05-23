const express = require('express');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const _ = require('lodash');

const app = express();
app.use(express.json());

const JWT_SECRET = process.env.JWT_SECRET || 'skyroute-dev-secret';

// Auth: issue JWT on login
app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  // Demo: accept any non-empty credentials
  if (!email || !password) return res.status(400).json({ error: 'Missing credentials' });

  const token = jwt.sign({ email, role: 'user' }, JWT_SECRET, { expiresIn: '1h' });
  res.json({ token });
});

// Auth: verify JWT middleware
function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: 'No token' });
  try {
    req.user = jwt.verify(header.replace('Bearer ', ''), JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

// Flight search: calls GDS APIs via axios
app.get('/api/search', requireAuth, async (req, res) => {
  const { origin, destination, date } = req.query;
  if (!origin || !destination || !date) {
    return res.status(400).json({ error: 'Missing search params' });
  }

  try {
    // In a real app: parallel calls to Amadeus + Sabre
    // Demo: returns mock fares
    const fares = mockFareSearch(origin, destination, date);
    const ranked = _.orderBy(fares, ['price'], ['asc']);
    const unique = _.uniqBy(ranked, 'flightNumber');
    res.json({ fares: unique });
  } catch (err) {
    res.status(500).json({ error: 'Search failed', detail: err.message });
  }
});

// Cart operations
const carts = new Map();

app.post('/api/cart', requireAuth, (req, res) => {
  const { fare } = req.body;
  const cartId = `cart-${Date.now()}`;
  carts.set(cartId, { fare, userId: req.user.email, createdAt: Date.now() });
  res.json({ cartId, total: formatPrice(fare.price, fare.currency) });
});

app.get('/api/cart/:cartId', requireAuth, (req, res) => {
  const cart = carts.get(req.params.cartId);
  if (!cart) return res.status(404).json({ error: 'Cart not found' });
  res.json(cart);
});

// Ugly formatPrice — candidate for refactor demo
function formatPrice(amount, currency) {
  // Float arithmetic — intentionally broken for demo
  const rounded = Math.round(amount * 100) / 100;
  return currency + ' ' + rounded.toFixed(2);
}

function mockFareSearch(origin, destination, date) {
  return [
    { flightNumber: 'SK101', origin, destination, date, price: 234.99, currency: 'GBP', airline: 'SkyAir' },
    { flightNumber: 'SK205', origin, destination, date, price: 189.50, currency: 'GBP', airline: 'SkyAir' },
    { flightNumber: 'BA442', origin, destination, date, price: 312.00, currency: 'GBP', airline: 'BritAir' },
    { flightNumber: 'SK101', origin, destination, date, price: 234.99, currency: 'GBP', airline: 'SkyAir' }, // duplicate
  ];
}

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`SkyRoute demo server on :${PORT}`));
