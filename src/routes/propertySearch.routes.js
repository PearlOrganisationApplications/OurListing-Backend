import express from 'express';
import { publicSearchProperties } from '../controllers/propertySearch.controller.js';

const router = express.Router();

// Public property search endpoint (price, location, latitude/longitude, or combined)
router.get('/search', publicSearchProperties);

export default router;
