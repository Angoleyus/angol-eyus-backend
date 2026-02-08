require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const Stripe = require('stripe');
const OpenAI = require('openai');

// --- Configuration & Simulation Fallbacks ---
const PORT = process.env.PORT || 10000;
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_mock';
const DATABASE_URL = process.env.DATABASE_URL;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

// Initialize Services
const app = express();
const stripe = new Stripe(STRIPE_SECRET_KEY);
let openai;
if (OPENAI_API_KEY) {
    openai = new OpenAI({ apiKey: OPENAI_API_KEY });
}

// Middleware
app.use(cors());
app.use(express.json());

// Database Connection
const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// --- HELPER FUNCTIONS ---

const generateToken = (user) => {
    return jwt.sign({ id: user.id, email: user.email, is_pro: user.is_pro }, process.env.JWT_SECRET || 'secret_key_mock', { expiresIn: '7d' });
};

// Mock AI Logic for Free/Demo users (or if no API key)
const backupVerdict = (idea) => {
    const brutalReasons = [
        "Market/founder fit is non-existent.",
        "Solution searches for a problem that doesn't exist.",
        "Competitors have 1000x your budget and established moats.",
        "Unit economics are fundamentally broken from day one.",
        "Distribution strategy relies on 'hope' which is not a strategy."
    ];

    // Deterministic-ish random selection based on string length
    const hash = idea.length % 5;
    const reasons = [brutalReasons[hash], brutalReasons[(hash + 1) % 5], brutalReasons[(hash + 2) % 5]];

    return {
        verdict: "KILL",
        reasons: reasons,
        hidden_risk: "You are emotionally attached to this idea, which blinds you to the reality that it is a feature, not a product."
    };
};

// --- ROUTES ---

// 1. Health & Setup (creates table if not exists - auto-migration for MVP)
app.get('/', async (req, res) => {
    try {
        await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        password VARCHAR(255) NOT NULL,
        is_pro BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS ideas (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        idea_text TEXT NOT NULL,
        verdict JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
        res.send({ status: "Angol Eyus Backend Online", db: "Connected & Migrated" });
    } catch (err) {
        console.error(err);
        res.status(500).send({ error: "Database Connection Failed", details: err.message });
    }
});

// 2. Auth: Register
app.post('/register', async (req, res) => {
    const { email, password } = req.body;
    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        const result = await pool.query(
            'INSERT INTO users (email, password) VALUES ($1, $2) RETURNING id, email, is_pro',
            [email, hashedPassword]
        );
        const user = result.rows[0];
        const token = generateToken(user);
        res.json({ user, token });
    } catch (err) {
        if (err.code === '23505') return res.status(400).json({ error: "Email already exists" });
        res.status(500).json({ error: "Server error" });
    }
});

// 3. Auth: Login
app.post('/login', async (req, res) => {
    const { email, password } = req.body;
    try {
        const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
        if (result.rows.length === 0) return res.status(400).json({ error: "Invalid credentials" });

        const user = result.rows[0];
        const valid = await bcrypt.compare(password, user.password);
        if (!valid) return res.status(400).json({ error: "Invalid credentials" });

        const token = generateToken(user);
        res.json({ user: { id: user.id, email: user.email, is_pro: user.is_pro }, token });
    } catch (err) {
        res.status(500).json({ error: "Server error" });
    }
});

// Middleware: Authenticated
const authenticate = (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: "No token provided" });

    const token = authHeader.split(' ')[1];
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET || 'secret_key_mock');
        req.user = decoded;
        next();
    } catch (err) {
        res.status(401).json({ error: "Invalid token" });
    }
};

// 4. Judge Idea (The Core Logic)
app.post('/judge', authenticate, async (req, res) => {
    const { idea } = req.body;
    if (!idea) return res.status(400).json({ error: "Idea required" });

    try {
        // Check if user is pro (simulated for now if updated via DB)
        // We re-fetch user to get latest status
        const userResult = await pool.query('SELECT is_pro FROM users WHERE id = $1', [req.user.id]);
        const isPro = userResult.rows[0]?.is_pro || false;

        let verdictData;

        try {
            if (openai) {
                const prompt = `
          You are Angol Eyus, a cold, brutal, logical startup validator.
          Analyze this idea: "${idea}".
          Return ONLY a valid JSON object with these keys:
          - verdict: "KILL" or "PROCEED" (Be extremely strict. 95% of ideas should be KILL)
          - reasons: [Array of 3 short, harsh sentences explaining why]
          - hidden_risk: "A single sentence revealing a devastating blindspot."
          
          Do not include markdown formatting. Just the JSON.
        `;
                const completion = await openai.chat.completions.create({
                    messages: [{ role: "system", content: prompt }],
                    model: "gpt-3.5-turbo",
                });
                const content = completion.choices[0].message.content.trim();
                // Remove Markdown code block if present
                const jsonStr = content.replace(/^```json/, '').replace(/```$/, '');
                verdictData = JSON.parse(jsonStr);
            } else {
                throw new Error("No AI Key");
            }
        } catch (aiError) {
            console.log("Using backup AI logic:", aiError.message);
            verdictData = backupVerdict(idea);
        }

        // Save to DB
        await pool.query(
            'INSERT INTO ideas (user_id, idea_text, verdict) VALUES ($1, $2, $3)',
            [req.user.id, idea, verdictData]
        );

        // Filter response for Free users
        if (!isPro) {
            return res.json({
                verdict: verdictData.verdict,
                reasons: ["BLURRED FOR FREE USERS", "BLURRED FOR FREE USERS", "BLURRED FOR FREE USERS"],
                hidden_risk: "HIDDEN. UPGRADE TO VIEW.",
                is_blurred: true
            });
        }

        res.json({ ...verdictData, is_blurred: false });

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Judgment failed" });
    }
});

// 5. User Info
app.get('/me', authenticate, async (req, res) => {
    try {
        const userRes = await pool.query('SELECT id, email, is_pro FROM users WHERE id = $1', [req.user.id]);
        const ideasRes = await pool.query('SELECT * FROM ideas WHERE user_id = $1 ORDER BY created_at DESC', [req.user.id]);
        res.json({ user: userRes.rows[0], history: ideasRes.rows });
    } catch (err) {
        res.status(500).json({ error: "Server error" });
    }
});

// 6. Stripe Payment Initiation
app.post('/checkout', authenticate, async (req, res) => {
    try {
        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            line_items: [{
                price_data: {
                    currency: 'usd',
                    product_data: { name: 'Angol Eyus PRO' },
                    unit_amount: 500, // $5.00
                },
                quantity: 1,
            }],
            mode: 'payment',
            success_url: `${process.env.FRONTEND_URL}/dashboard?upgrade=success`,
            cancel_url: `${process.env.FRONTEND_URL}/dashboard`,
            metadata: { userId: req.user.id.toString() }
        });
        res.json({ url: session.url });
    } catch (err) {
        res.status(500).json({ error: "Stripe error", details: err.message });
    }
});

// 7. Stripe Webhook (Simplified for MVP - User upgrade)
// NOTE: In production, use raw body parser for signature verification.
// For this MVP, we will offer a simpler "Upgrade" endpoint for testing if Stripe webhook is too complex to setup without a public URL.
// But let's add a "Simulate Upgrade" endpoint for the prompt's requirements ("Paid users (simulated)").
app.post('/simulate-upgrade', authenticate, async (req, res) => {
    // Allow upgrade logic for demo purposes
    try {
        await pool.query('UPDATE users SET is_pro = TRUE WHERE id = $1', [req.user.id]);
        res.json({ success: true, message: "User upgraded to PRO (Simulation)" });
    } catch (err) {
        res.status(500).json({ error: "Upgrade failed" });
    }
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
