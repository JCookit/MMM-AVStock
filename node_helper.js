const YahooFinance = require('yahoo-finance2').default;
const moment = require('moment');

var NodeHelper = require("node_helper")

const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const RATE_LIMIT_RETRY_DELAY_MS = 10000;
const CLIENT_RESET_FAILURE_CYCLES = 2;


module.exports = NodeHelper.create({
    start: function() {
        this.config = null;
        this.initial = true;
        this.stocks = {};
        this.isRunning = false;
        this.pendingRefresh = false;
        this.yahooFinance = this.createYahooClient();
        this.failedQuoteCycles = 0;
    },


    createYahooClient: function() {
        return new YahooFinance({ suppressNotices: ['yahooSurvey', 'ripHistorical'] });
    },

    socketNotificationReceived: function(noti, payload) {
        if (noti == "INIT" && !this.config) {
            this.config = payload;
            console.log("[MMM-AVStock] Initialized.");
        } else if (noti == "GET_STOCKDATA") {
            this.config = payload;
            this.log("Performing stock API calls...");
            this.scheduleCallAPI(this.config);
            var interval = this.config.callInterval
            this.log("Interval: " + Math.round(interval/1000));
        }
    },

    scheduleCallAPI: async function(cfg) {
        if (this.isRunning) {
            this.pendingRefresh = true;
            console.warn("[MMM-AVStock] Stock refresh already running; queued one follow-up refresh.");
            return;
        }

        this.isRunning = true;
        try {
            do {
                this.pendingRefresh = false;
                await this.callAPI(this.config || cfg);
            } while (this.pendingRefresh);
        } finally {
            this.isRunning = false;
        }
    },
    
    callAPI: async function(cfg) {
        var refreshStartedAt = new Date().toISOString();
        var refreshHadError = false;
        var quoteSuccesses = 0;
        var quoteFailures = 0;
        var rateLimitFailures = 0;

        for (var i = 0; i < cfg.symbols.length; i++) {
            var symbol = cfg.symbols[i];
            var stock = {
                symbol: symbol,
                quotes: null,
                historical: null,
                errors: {},
                updatedAt: new Date().toISOString()
            };
            this.log("Calling quote for stock: " + symbol)
            
            // Add delay between requests to avoid rate limiting
            if (i > 0) {
                this.log("Waiting 0.5 seconds to avoid rate limiting...");
                await this.delay(500);
            }
            
            var quoteResult = await this.fetchWithRetry("quote", symbol, cfg, () => {
                return this.yahooFinance.quoteSummary(symbol, {modules: ['price']});
            });
            if (quoteResult.ok) {
                stock.quotes = quoteResult.data;
                quoteSuccesses++;
            } else {
                stock.errors.quote = quoteResult.error;
                refreshHadError = true;
                quoteFailures++;
                if (this.isRateLimit(quoteResult.error)) rateLimitFailures++;
            }
            
            // Add small delay between quote and historical calls
            await this.delay(500);
            
            var historicalResult = await this.fetchWithRetry("historical", symbol, cfg, () => {
                return this.yahooFinance.chart(symbol, {
                    period1: moment().subtract(cfg.chartDays, 'days').toDate(),
                    period2: new Date(),
                    interval: '1d'
                });
            });
            if (historicalResult.ok) {
                stock.historical = historicalResult.data;
            } else {
                stock.errors.historical = historicalResult.error;
                refreshHadError = true;
            }
            
            this.sendSocketNotification("UPDATE_STOCK", stock);
        }

        this.sendSocketNotification("STOCK_REFRESH_STATUS", {
            hadError: refreshHadError,
            startedAt: refreshStartedAt,
            completedAt: new Date().toISOString()
        });

        console.log('[MMM-AVStock] Refresh completed: quotes=' + quoteSuccesses + '/' + cfg.symbols.length + ', failures=' + quoteFailures + ', hadError=' + refreshHadError);

        if (quoteSuccesses > 0) {
            this.failedQuoteCycles = 0;
        } else if (quoteFailures > 0 && rateLimitFailures !== quoteFailures) {
            this.failedQuoteCycles++;
            if (this.failedQuoteCycles >= CLIENT_RESET_FAILURE_CYCLES) {
                this.yahooFinance = this.createYahooClient();
                this.failedQuoteCycles = 0;
                console.warn('[MMM-AVStock] Recreated Yahoo client after consecutive refreshes without quotes.');
            }
        } else {
            this.failedQuoteCycles = 0;
        }
    },

    fetchWithRetry: async function(operation, symbol, cfg, fetcher) {
        var timeoutMs = cfg.requestTimeout || cfg.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;

        try {
            return {
                ok: true,
                data: await this.withTimeout(fetcher(), timeoutMs, operation, symbol)
            };
        } catch (error) {
            if (this.isRateLimit(error)) {
                console.warn(`[MMM-AVStock] Rate limited for ${symbol} ${operation}, waiting ${RATE_LIMIT_RETRY_DELAY_MS / 1000}s before retry.`);
                await this.delay(RATE_LIMIT_RETRY_DELAY_MS);
                try {
                    var retryData = await this.withTimeout(fetcher(), timeoutMs, operation, symbol);
                    console.log(`[MMM-AVStock] Retry successful for ${symbol} ${operation}.`);
                    return {
                        ok: true,
                        data: retryData
                    };
                } catch (retryError) {
                    var retryFailure = this.describeError(retryError);
                    console.error(`[MMM-AVStock] ${operation} retry failed for ${symbol}: ${retryFailure.message}`);
                    return {
                        ok: false,
                        error: retryFailure
                    };
                }
            }

            var failure = this.describeError(error);
            console.error(`[MMM-AVStock] ${operation} failed for ${symbol}: ${failure.message}`);
            return {
                ok: false,
                error: failure
            };
        }
    },

    withTimeout: function(promise, timeoutMs, operation, symbol) {
        var timeout;
        var timeoutPromise = new Promise((resolve, reject) => {
            timeout = setTimeout(() => {
                var error = new Error(`${operation} request timed out after ${timeoutMs}ms for ${symbol}`);
                error.code = "ETIMEDOUT";
                reject(error);
            }, timeoutMs);
        });

        return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeout));
    },

    isRateLimit: function(error) {
        var message = (error && error.message) ? error.message : "";
        var status = error && (error.status || error.statusCode || error.code);
        return status === 429 || message.includes("429") || message.includes("Too Many Requests");
    },

    describeError: function(error) {
        return {
            message: (error && error.message) ? error.message : String(error),
            code: error && error.code,
            status: error && (error.status || error.statusCode),
            name: error && error.name
        };
    },
    
    delay: function(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    },
    
      
    log: function (msg) {
        if (this.config && this.config.debug) {
            console.log(this.name + ": ", (msg));
        }
    },
})
