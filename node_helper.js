const YahooFinance = require('yahoo-finance2').default;
const yfinance2 = new YahooFinance({ suppressNotices: ['yahooSurvey', 'ripHistorical'] });
const moment = require('moment');

var NodeHelper = require("node_helper")


module.exports = NodeHelper.create({
    start: function() {
        this.config = null;
        this.initial = true;
        this.stocks = {};
        this.isrunning = false;
    },


    socketNotificationReceived: function(noti, payload) {
        if (noti == "INIT" && !this.isRunning) {
            this.config = payload;
            console.log("[MMM-AVStock] Initialized.");
        } else if (noti == "GET_STOCKDATA") {
            this.config = payload;
            this.log("Performing stock API calls...");
            this.callAPI(this.config);
            var interval = this.config.callInterval
            this.log("Interval: " + Math.round(interval/1000));
            /*var self = this;
            clearInterval(this.callInterval); 
            this.callInterval = setInterval(() => {
                self.callAPI(this.config.symbols);
            }, interval);*/
        }
    },

    
    callAPI: async function(cfg) {
        var self = this;
        for (var i = 0; i < cfg.symbols.length; i++) {
            var stock = {};
            this.log("Calling quote for stock: " + cfg.symbols[i])
            
            // Add delay between requests to avoid rate limiting
            if (i > 0) {
                this.log("Waiting 0.5 seconds to avoid rate limiting...");
                await this.delay(500);
            }
            
            try {
		        stock.quotes = await yfinance2.quoteSummary(cfg.symbols[i], {modules: ['price']});
	        } catch (error) {
                if (error.message.includes('429') || error.message.includes('Too Many Requests')) {
                    console.warn(`Rate limited for ${cfg.symbols[i]}, waiting 10 seconds...`);
                    await this.delay(10000);
                    // Retry once
                    try {
                        stock.quotes = await yfinance2.quoteSummary(cfg.symbols[i], {modules: ['price']});
                        this.log(`Retry successful for ${cfg.symbols[i]} quotes`);
                    } catch (retryError) {
                        stock.quotes = "";
                        console.error("Rate limit retry failed for quotes: " + cfg.symbols[i]);
                    }
                } else {
                    stock.quotes = "";
                    console.error("Error in loading quote data for Symbol "+ cfg.symbols[i]);
                    self.log(error);
                }
			};
            
            // Add small delay between quote and historical calls
            await this.delay(500);
            
            try {
				stock.historical = await yfinance2.chart(cfg.symbols[i], {
                    period1: moment().subtract(cfg.chartDays, 'days').toDate(),
                    period2: new Date(),
                    interval: '1d'
                });
            } catch (error) {
                if (error.message.includes('429') || error.message.includes('Too Many Requests')) {
                    console.warn(`Rate limited for ${cfg.symbols[i]} historical data, waiting 10 seconds...`);
                    await this.delay(10000);
                    // Retry once
                    try {
                        stock.historical = await yfinance2.chart(cfg.symbols[i], {
                            period1: moment().subtract(cfg.chartDays, 'days').toDate(),
                            period2: new Date(),
                            interval: '1d'
                        });
                        this.log(`Retry successful for ${cfg.symbols[i]} historical data`);
                    } catch (retryError) {
                        stock.historical = "";
                        console.error("Rate limit retry failed for historical data: " + cfg.symbols[i]);
                    }
                } else {
                    stock.historical = "";
                    console.error("Error in loading historical data for Symbol "+ cfg.symbols[i], error.message);
                }
			};
            
            self.sendSocketNotification("UPDATE_STOCK", stock);
        }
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
