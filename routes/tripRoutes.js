const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const {
  generateNewTrip,
  getUserTrips,
  getTripById,
  updateTrip,
  deleteTrip,
  regenerateDay
} = require('../controllers/tripController');

// All trip routes are private and scoped to req.user.id
router.use(auth);

router.post('/generate', generateNewTrip);
router.get('/', getUserTrips);
router.get('/:id', getTripById);
router.put('/:id', updateTrip);
router.delete('/:id', deleteTrip);
router.post('/:id/regenerate-day', regenerateDay);

module.exports = router;
