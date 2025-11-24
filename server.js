// server.js
require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const bodyParser = require('body-parser');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const cors = require('cors');
const swaggerUi = require('swagger-ui-express');
const yamlJs = require('yamljs');
const swaggerDocument = yamlJs.load('swagger.yaml');


const {
  DB_HOST = 'localhost',
  DB_USER = 'root',
  DB_PASS = '',
  DB_NAME = 'task_manager',
  SESSION_SECRET = 'muuda_see_pikkaks_ja_salajaseks',
  PORT = 3000
} = process.env;

async function createDbPool() {
  const pool = mysql.createPool({
    host: DB_HOST,
    user: DB_USER,
    password: DB_PASS,
    database: DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    charset: 'utf8mb4'
  });
  return pool;
}



(async () => {
  const pool = await createDbPool();

  const app = express();

  // Use the Swagger UI
    app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

  // CORS: lubame sama orgaanilt frontend (või kohanda origin)
  app.use(cors({
    origin: true, // kui frontend samal hostil, saab jätta true; kui eraldi, pane 'http://localhost:3000' vms
    credentials: true
  }));

  app.use(bodyParser.json());

  // Session store MySQL
  const sessionStore = new MySQLStore({
    // kasutame sama connectionOptions, kuid express-mysql-session loob tabeli automaatselt
    host: DB_HOST,
    port: 3306,
    user: DB_USER,
    password: DB_PASS,
    database: DB_NAME
  });

  app.use(session({
    key: 'sid',
    secret: SESSION_SECRET,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: false, // kui HTTPS kasutusele võtta (prod), pane true
      maxAge: 24 * 60 * 60 * 1000 // 1 päev
    }
  }));

  //kasutaja registreerimise valideerimine
  function validateRegistration(email, password) {
    if (!email || !password) {
      return 'Email ja parool on vajalikud';
    } 
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return 'Emaili formaat on vigane';
    }
    if (password.length < 5) {
      return 'Parool peab olema vähemalt 5 tähemärki pikk';
    }
    if (!/[A-Z]/.test(password)) {
      return 'Parool peab sisaldama vähemalt ühte suurtähte';
    }
    if (!/[0-9]/.test(password)) {
      return 'Parool peab sisaldama vähemalt ühte numbrit';
    }
    if (!/[!@#\$%^&*]/.test(password)) {
      return 'Parool peab sisaldama vähemalt ühte erimärki (!@#$%^&*)';
    }
    
    return null;
  }

  // Abifunktsioonid
  async function getUserByEmail(email) {
    const [rows] = await pool.query('SELECT * FROM users WHERE email = ?', [email]);
    return rows[0];
  }

  async function createUser(email, password) {
    const hash = await bcrypt.hash(password, 10);
    const [res] = await pool.query('INSERT INTO users (email, password_hash) VALUES (?, ?)', [email, hash]);
    return res.insertId;
  }

  async function getUserById(id) {
    const [rows] = await pool.query('SELECT id, email, created_at FROM users WHERE id = ?', [id]);
    return rows[0];
  }

  // Routes

  // Register
  app.post('/register', async (req, res) => {
    const { email, password } = req.body;
    const validationError = validateRegistration(email, password);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }
    try {
      const existing = await getUserByEmail(email);
      if (existing) return res.status(409).send('Kasutaja juba olemas');
      const userId = await createUser(email, password);
      res.status(201).json({ id: userId, email });
    } catch (err) {
      console.error(err);
      res.status(500).send('Serveri viga');
    }
  });

  // Login -> loob sessiooni (cookie)
app.post('/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email ja parool peavad olema täidetud' });
  }

  try {
    const user = await getUserByEmail(email);
    if (!user) return res.status(401).send('Vale email või parool');

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).send('Vale email või parool');

    req.session.user = { id: user.id, email: user.email };
    res.json({ email: user.email });

  } catch (err) {
    console.error(err);
    res.status(500).send('Serveri viga');
  }
});


  // Logout
  app.post('/logout', (req, res) => {
    req.session.destroy(err => {
      if (err) {
        console.error('Session destroy error', err);
        return res.status(500).send('Viga väljalogimisel');
      }
      // eemaldame cookie kliendilt
      res.clearCookie('sid');
      res.sendStatus(200);
    });
  });

  // middleware: autentimine
  function requireAuth(req, res, next) {
    if (req.session && req.session.user && req.session.user.id) {
      next();
    } else {
      res.status(401).send('Not authenticated');
    }
  }

  // TASK CRUD

  // GET /tasks - kasutaja oma ülesanded
  app.get('/tasks', requireAuth, async (req, res) => {
    try {
      const uid = req.session.user.id;
      const [rows] = await pool.query('SELECT id, title, description, done, created_at, updated_at FROM tasks WHERE user_id = ? ORDER BY created_at DESC', [uid]);
      // Tõmba done TINYINT -> boolean
      const tasks = rows.map(r => ({ ...r, done: !!r.done }));
      res.json(tasks);
    } catch (err) {
      console.error(err);
      res.status(500).send('Viga andmebaasis');
    }
  });

  // POST /tasks - loo ülesanne
  app.post('/tasks', requireAuth, async (req, res) => {
    const uid = req.session.user.id;
    const { title, description } = req.body;
    if (!title) return res.status(400).send('Title required');
    try {
      const [result] = await pool.query('INSERT INTO tasks (user_id, title, description) VALUES (?, ?, ?)', [uid, title, description || null]);
      const insertId = result.insertId;
      const [rows] = await pool.query('SELECT id, title, description, done, created_at, updated_at FROM tasks WHERE id = ?', [insertId]);
      const task = rows[0];
      task.done = !!task.done;
      res.status(201).json(task);
    } catch (err) {
      console.error(err);
      res.status(500).send('Viga loomisel');
    }
  });

  // PUT /tasks/:id - uuenda
  app.put('/tasks/:id', requireAuth, async (req, res) => {
    const uid = req.session.user.id;
    const id = req.params.id;
    const { title, description, done } = req.body;
    try {
      // kontrolli, et task kuulub kasutajale
      const [rows] = await pool.query('SELECT id FROM tasks WHERE id = ? AND user_id = ?', [id, uid]);
      if (!rows.length) return res.status(404).send('Not found');
      await pool.query('UPDATE tasks SET title = ?, description = ?, done = ? WHERE id = ? AND user_id = ?', [title || '', description || null, done ? 1 : 0, id, uid]);
      const [r2] = await pool.query('SELECT id, title, description, done, created_at, updated_at FROM tasks WHERE id = ?', [id]);
      const task = r2[0]; if (!task) return res.status(404).send('Not found');
      task.done = !!task.done;
      res.json(task);
    } catch (err) {
      console.error(err);
      res.status(500).send('Viga uuendamisel');
    }
  });

  // DELETE /tasks/:id
  app.delete('/tasks/:id', requireAuth, async (req, res) => {
    const uid = req.session.user.id;
    const id = req.params.id;
    try {
      const [rows] = await pool.query('SELECT id FROM tasks WHERE id = ? AND user_id = ?', [id, uid]);
      if (!rows.length) return res.status(404).send('Not found');
      await pool.query('DELETE FROM tasks WHERE id = ? AND user_id = ?', [id, uid]);
      res.sendStatus(204);
    } catch (err) {
      console.error(err);
      res.status(500).send('Viga kustutamisel');
    }
  });

  // Serve static public folder (frontend)
  const path = require('path');
  app.use(express.static(path.join(__dirname, 'public')));

  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });

})();
