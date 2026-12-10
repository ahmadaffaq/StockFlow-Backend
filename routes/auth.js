const express = require('express');
const router = express.Router();
const { login, logout, register, forgotPassword, resetPassword } = require('../controllers/authController');
const { auth, admin } = require('../middleware/auth');
const tenantScope = require('../middleware/tenant');
const rateLimit = require('../middleware/rateLimit');

const User = require('../models/User');

const authWindowMs = 15 * 60 * 1000;
const defaultAuthLimit = process.env.NODE_ENV === 'development' ? 60 : 10;
const loginLimiter = rateLimit({ windowMs: authWindowMs, max: Number(process.env.LOGIN_RATE_LIMIT_MAX) || defaultAuthLimit });
const signupLimiter = rateLimit({ windowMs: authWindowMs, max: Number(process.env.SIGNUP_RATE_LIMIT_MAX) || defaultAuthLimit });
const resetRequestLimiter = rateLimit({ windowMs: authWindowMs, max: Number(process.env.PASSWORD_RESET_RATE_LIMIT_MAX) || (process.env.NODE_ENV === 'development' ? 30 : 5) });
const resetLimiter = rateLimit({ windowMs: authWindowMs, max: Number(process.env.PASSWORD_RESET_RATE_LIMIT_MAX) || defaultAuthLimit });
router.post('/login', loginLimiter, login);
router.post('/logout', logout);
// Restore the current user's session after a page refresh using the HttpOnly cookie.
// With no session cookie or token at all, answer "nobody signed in" normally
// rather than 401, so every visit to the sign-in page doesn't log an error.
// An expired or invalid session still gets 401 from auth.
const noCredentials = (req, res, next) => {
	if (!req.cookies?.stockflow_token && !(req.header('Authorization') || '').startsWith('Bearer ')) return res.json({ user: null });
	next();
};
router.get('/session', noCredentials, auth, (req, res) => {
	res.json({ user: {
		id: String(req.user._id),
		username: req.user.username,
		email: req.user.email,
		role: req.user.role,
		tenantId: String(req.user.tenantId),
		permissions: req.user.permissions
	} });
});
router.post('/register', signupLimiter, register);
router.post('/signup', signupLimiter, register);
router.post('/forgot-password', resetRequestLimiter, forgotPassword);
router.post('/reset-password', resetLimiter, resetPassword);


// Update seller info
router.put('/update/:id', auth, tenantScope, async (req, res) => {
	try {
		const { shopName, username, sellingPoint, address, phone, productCategory, email, password } = req.body;
		if (req.user.role !== 'admin' && req.user.id !== req.params.id) {
			return res.status(403).json({ message: 'You can only update your own account' });
		}
		const user = await User.findById(req.params.id);
		if (!user) return res.status(404).json({ message: 'Seller not found' });

		// Update fields
		if (shopName) user.shopName = shopName;
		if (username) user.username = username;
		if (sellingPoint) user.sellingPoint = sellingPoint;
		if (address !== undefined) user.address = String(address).trim();
		if (phone !== undefined) user.phone = String(phone).trim();
		if (productCategory) user.productCategory = productCategory;
		if (email !== undefined) {
			if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'A valid email is required' });
			user.email = email;
		}

		// If password is provided, set it and increment passwordVersion
		// The pre-save middleware will handle hashing
		if (password) {
			if (password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) return res.status(400).json({ message: 'Password must be at least 12 characters and no more than 72 UTF-8 bytes' });
			user.password = password;
			user.passwordVersion = (user.passwordVersion || 0) + 1;
		}

		await user.save();
		res.json({ message: 'Seller updated successfully', user: user.toJSON() });
	} catch (err) {
		res.status(500).json({ message: 'Failed to update seller' });
	}
});

// Delete seller
router.delete('/delete/:id', auth, tenantScope, admin, async (req, res) => {
	try {
		const user = await User.findByIdAndDelete(req.params.id);
		if (!user) return res.status(404).json({ message: 'Seller not found' });
		res.json({ message: 'Seller deleted successfully' });
	} catch (err) {
		res.status(500).json({ message: 'Failed to delete seller' });
	}
});

module.exports = router;
