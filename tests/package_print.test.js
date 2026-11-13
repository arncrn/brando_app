jest.mock('../models/packages', () => ({ findById: jest.fn() }));
jest.mock('../models/items', () => ({ findInPackage: jest.fn() }));
jest.mock('../lib/useMulter', () => ({
  none: () => (req, res, next) => next(),
}));
jest.mock('../utils/middleware', () => ({
  requiresAuthentication: (req, res, next) => next(),
  packageAuthentication: (req, res, next) => next(),
}));

const express = require('express');
const supertest = require('supertest');
const Packages = require('../models/packages');
const Clothing = require('../models/items');
const packageRouter = require('../controllers/packages');

const app = express();
app.use('/packages', packageRouter);
const api = supertest(app);

test.each([
  ['zero shipping', '0.00', '0.00', 0, '100.00', '0.00', '50.00'],
  ['item shipping', '10.00', '10.00', 0, '100.00', '10.00', '40.00'],
  ['package shipping fallback', null, '10.00', 0, '100.00', '10.00', '40.00'],
  ['tax and shipping', '10.00', '10.00', 8, '108.00', '10.00', '32.00'],
])(
  'package print profit deducts costs: %s',
  async (name, itemShipping, packagePrice, tax, expectedCost, expectedShipping, expectedProfit) => {
    Packages.findById.mockResolvedValue({ id: 1, price: packagePrice });
    Clothing.findInPackage.mockResolvedValue([
      {
        id: 1,
        purchase_price: '100.00',
        sold_price: '150.00',
        shipping_cost: itemShipping,
        receipt_id: 1,
        tax,
      },
    ]);

    const response = await api.get('/packages/packageitems/1').expect(200);

    expect(response.body).toMatchObject({
      sumOfItems: expectedCost,
      totalShipping: expectedShipping,
      totalSelling: '150.00',
      totalProfit: expectedProfit,
    });
  }
);
