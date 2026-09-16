const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

let clientsCreated = 0;
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
    if (request === 'yahoo-finance2') {
        return { default: class YahooFinance { constructor() { clientsCreated++; } } };
    }
    if (request === 'moment') return () => ({ subtract: () => ({ toDate: () => new Date() }) });
    if (request === 'node_helper') return { create: definition => definition };
    return originalLoad.call(this, request, parent, isMain);
};
const helper = require('../node_helper');
Module._load = originalLoad;

function makeHelper(results) {
    clientsCreated = 0;
    const instance = Object.assign({}, helper);
    const notifications = [];
    instance.start();
    instance.delay = async () => {};
    instance.sendSocketNotification = (name, payload) => notifications.push({ name, payload });
    instance.fetchWithRetry = async operation => operation === 'quote'
        ? results.shift()
        : { ok: true, data: { quotes: [] } };
    return { instance, notifications };
}

test('recreates Yahoo client after two failed refreshes and logs status', async () => {
    const { instance, notifications } = makeHelper([
        { ok: false, error: { message: 'fetch failed' } },
        { ok: false, error: { message: 'fetch failed' } }
    ]);
    const config = { symbols: ['MSFT'], chartDays: 30 };
    await instance.callAPI(config);
    assert.equal(clientsCreated, 1);
    await instance.callAPI(config);
    assert.equal(clientsCreated, 2);
    assert.equal(notifications.filter(n => n.name === 'STOCK_REFRESH_STATUS').length, 2);
    assert.equal(notifications.at(-1).payload.hadError, true);
});

test('successful quotes reset the failure streak', async () => {
    const { instance } = makeHelper([
        { ok: false, error: { message: 'fetch failed' } },
        { ok: true, data: { price: { symbol: 'MSFT' } } },
        { ok: false, error: { message: 'fetch failed' } }
    ]);
    const config = { symbols: ['MSFT'], chartDays: 30 };
    await instance.callAPI(config);
    await instance.callAPI(config);
    await instance.callAPI(config);
    assert.equal(clientsCreated, 1);
    assert.equal(instance.failedQuoteCycles, 1);
});

test('rate limiting does not recreate the client', async () => {
    const { instance } = makeHelper([
        { ok: false, error: { message: '429 Too Many Requests', status: 429 } },
        { ok: false, error: { message: '429 Too Many Requests', status: 429 } }
    ]);
    const config = { symbols: ['MSFT'], chartDays: 30 };
    await instance.callAPI(config);
    await instance.callAPI(config);
    assert.equal(clientsCreated, 1);
});

test('startup tagline distinguishes loading from failed first refresh', () => {
    let frontend;
    const context = {
        Module: { register: (_name, definition) => { frontend = definition; } },
        moment: () => ({ format: () => 'today' })
    };
    vm.runInNewContext(
        fs.readFileSync(path.join(__dirname, '..', 'MMM-AVStock.js'), 'utf8'),
        context
    );
    const stock = { ...frontend, config: { timeFormat: 'MMM D HH:mm' }, lastRefreshHadError: false };
    assert.equal(stock.getTaglineText(), 'Loading quotes...');
    stock.lastRefreshHadError = true;
    assert.equal(stock.getTaglineText(), 'Quotes unavailable (retrying)');
    stock.updateTime = Date.now();
    assert.equal(stock.getTaglineText(), 'Last quote: today (update failed)');
});
