import express from 'express';
import { login, register, logout, getUserProfile, updateUserProfile, searchProperties } from '../controllers/auth.controller.js';
import { forgotPassword, verifyForgotPasswordOtp, resetPassword } from '../controllers/passwordReset.controller.js';
import { protect } from '../middlewares/auth.middleware.js';
import { forgotPasswordIpLimiter, verifyOtpIpLimiter, resetPasswordIpLimiter } from '../middlewares/rateLimit.middleware.js';
import { upload } from "../middlewares/upload.middleware.js"

const router = express.Router();

router.post('/register', upload.single("profilePic"), register);
router.post('/login', login);
router.post('/logout', logout);
router.post('/forgot-password', forgotPasswordIpLimiter, forgotPassword);
router.post('/forgot-password/verify-otp', verifyOtpIpLimiter, verifyForgotPasswordOtp);
router.post('/reset-password', resetPasswordIpLimiter, resetPassword);
router.get('/profile', protect, getUserProfile);
router.put("/update-profile", protect, upload.single("profilePic"), updateUserProfile);
router.get("/search", protect, searchProperties);

export default router;
