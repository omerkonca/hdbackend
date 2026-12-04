const express = require('express');
const router = express.Router();
const apiController = require('../controllers/apiController');
const emailService = require('../services/emailService');
const { requireAdminToken } = require('../middlewares/auth');

// Public endpoints
router.get('/city-content', apiController.getCityContent);
router.get('/pharmacies/duty', apiController.getDutyPharmacies);
router.get('/news', apiController.getNews);
router.get('/news/item', apiController.getSingleNewsItem);
router.get('/news/single', apiController.getSingleNewsItem);
router.get('/news/full-text', apiController.getNewsFullText);
router.get('/finance', apiController.getFinance);
router.get('/fuel', apiController.getFuel);
router.get('/events', apiController.getEvents);
router.get('/outages', apiController.getOutages);
router.get('/road-closures', apiController.getRoadClosures);
router.get('/weather', apiController.getWeather);
router.get('/farmer', apiController.getFarmer);
router.get('/prayers', apiController.getPrayerTimes);
router.get('/obituaries', apiController.getObituaries);
router.get('/daily-briefing', apiController.getDailyBriefing);
router.get('/cron/evening-bulletin', apiController.cronEveningBulletin);
router.post('/premium/verify', apiController.premiumVerify);
router.post('/premium/status', apiController.premiumStatus);
router.get('/bulletin/full', apiController.getFullBulletin);
router.get('/instagram', async (req, res) => {
  try {
    const instagramFeedService = require('../services/instagramFeedService');
    const feed = await instagramFeedService.getFeed();
    return res.json(feed);
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message });
  }
});
router.use('/citizen-reports', require('./citizenReports'));
router.use('/listing-requests', require('./listingRequests'));
router.use('/discover', require('./discoverRoutes'));
router.use('/places', require('./placesRoutes'));
router.use('/announcements', require('./announcements'));

// Admin endpoints
router.get('/admin/check', requireAdminToken, (req, res) => res.json({ ok: true, message: 'Token gecerli.' }));
router.get('/admin/source-health', requireAdminToken, (req, res) => apiController.getSourceHealth(req, res));
router.get('/admin/dashboard-stats', requireAdminToken, (req, res) =>
  apiController.getDashboardStats(req, res),
);
router.get('/admin/detailed-analytics', requireAdminToken, (req, res) =>
  apiController.getDetailedAnalytics(req, res),
);
router.get('/admin/revenue', requireAdminToken, (req, res) =>
  apiController.getRevenueLedger(req, res),
);
router.get('/admin/revenue/:kind/:id/receipt', requireAdminToken, (req, res) =>
  apiController.getRevenueReceipt(req, res),
);
router.patch('/admin/revenue/:kind/:id', requireAdminToken, (req, res) =>
  apiController.patchRevenueRecord(req, res),
);
router.get('/admin/email-status', requireAdminToken, (req, res) => {
  res.json({ ok: true, ...emailService.getEmailStatus() });
});
router.post('/admin/test-email', requireAdminToken, async (req, res) => {
  const result = await emailService.sendTestEmail();
  if (!result.ok) {
    return res.status(500).json({ ok: false, ...result });
  }
  return res.json({
    ok: true,
    message: 'Test e-postası gönderildi.',
    to: result.to,
    provider: result.provider,
    messageId: result.id || null,
  });
});
router.get('/backups', requireAdminToken, apiController.getBackups);
router.post('/city-content', requireAdminToken, apiController.updateCityContent);
router.post('/city-content/update-branding', requireAdminToken, apiController.updateBrandingFields);
router.get('/admin/custom-events', requireAdminToken, apiController.getCustomEvents);
router.post('/admin/custom-events', requireAdminToken, apiController.updateCustomEvents);
router.post('/events/refresh', requireAdminToken, apiController.refreshEvents);
router.post('/city-content/restore-last', requireAdminToken, apiController.restoreLastBackup);
router.post('/pharmacies/refresh', requireAdminToken, apiController.refreshPharmacies);
router.post('/news/refresh', requireAdminToken, apiController.refreshNews);
router.post('/finance/refresh', requireAdminToken, apiController.refreshFinance);
router.post('/fuel/refresh', requireAdminToken, apiController.refreshFuel);
router.post('/outages/refresh', requireAdminToken, apiController.refreshOutages);
router.post('/road-closures/refresh', requireAdminToken, apiController.refreshRoadClosures);
router.post('/obituaries/refresh', requireAdminToken, apiController.refreshObituaries);
router.post('/daily-briefing/refresh', requireAdminToken, apiController.refreshDailyBriefing);

// AI News Endpoints
router.post('/admin/news/generate-draft', requireAdminToken, apiController.generateNewsDraft);
router.post('/admin/news/publish-draft', requireAdminToken, apiController.publishNewsDraft);
router.post('/admin/news/trigger-reporter', requireAdminToken, apiController.triggerAiReporter);
router.get('/admin/news/ai-settings', requireAdminToken, apiController.getAiNewsSettings);
router.post('/admin/news/ai-settings', requireAdminToken, apiController.saveAiNewsSettings);

// Verses Administration
router.get('/admin/verses', requireAdminToken, apiController.getVerses);
router.post('/admin/verses', requireAdminToken, apiController.saveVerse);
router.post('/admin/verses/generate-ai', requireAdminToken, apiController.generateAiVerse);
router.delete('/admin/verses/:id', requireAdminToken, apiController.deleteVerse);

// Outage & Road Closure AI Tools & Management
router.post('/admin/parse-outage-road', requireAdminToken, apiController.parseOutageRoadText);
router.post('/admin/publish-outage-road', requireAdminToken, apiController.publishOutageRoad);
router.get('/admin/outages-roads', requireAdminToken, apiController.getAdminOutagesRoads);
router.put('/admin/outages-roads/:type/:id', requireAdminToken, apiController.updateAdminOutageRoad);
router.delete('/admin/outages-roads/:type/:id', requireAdminToken, apiController.deleteAdminOutageRoad);

module.exports = router;
