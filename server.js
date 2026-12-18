require('dotenv').config({ path: __dirname + '/.env' });

const express = require('express');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const cheerio = require('cheerio');
const session = require('express-session');
const axios = require('axios');
const { google } = require('googleapis');
const path = require('path');
const ping = require('ping');
const fs = require('fs');
const hlsProxyRouter = require('./hls-proxy');
const crpTokenRouter = require('./crp-token'); 
const ical = require('node-ical');

const app = express();
const port = process.env.PORT || 3000;

// Building to Nutrislice school mapping ---
// Note: District Office is mapped to the IS menu
const SCHOOL_SLUG_MAP = {
  'HS': 'orono-high-school',
  'MS': 'orono-middle-school',
  'IS': 'orono-intermediate-school',
  'SE': 'schumann-elementary',
  'DC': 'discovery-center'
};

const deviceStatuses = new Map();
const deviceIPs = new Map();

// Building Groups Configuration
const BUILDING_GROUPS = {
  'SE': 'sign-se@orono.k12.mn.us',
  'IS': 'sign-is@orono.k12.mn.us', 
  'MS': 'sign-ms@orono.k12.mn.us',
  'HS': 'sign-hs@orono.k12.mn.us',
  'DC': 'sign-dc@orono.k12.mn.us',
  'DO': 'sign-do@orono.k12.mn.us',
  'AC': 'sign-ac@orono.k12.mn.us',
  'AT': 'sign-at@orono.k12.mn.us'
};

const BUILDING_NAMES = {
  'SE': 'Schumann Elementary',
  'IS': 'Intermediate School',
  'MS': 'Middle School',
  'HS': 'High School',
  'DC': 'Discovery Center',
  'DO': 'District Office',
  'AC': 'Activity Center',
  'AT': 'Athletics/Activites'
};

// Athletic schedule configuration
const ICAL_FEED_URL = 'https://www2.arbitersports.com/ICal/School/schedule.ics?id=O4L9A8VUjJaJ63dVuusK5Q%3d%3d';
const SCHEDULE_CACHE_DURATION = 15 * 60 * 1000; // 15 minutes

const BOUND_ICAL_FEED_URL = 'https://gobound.com/mn/schools/orono/calendar/ical/f8d16296c226400';

let boundScheduleCache = {
    data: null,
    timestamp: null
};

// Schedule cache
let scheduleCache = {
    data: null,
    timestamp: null
};

const ADMIN_GROUP = 'sign-admin@orono.k12.mn.us';

// Cache for group memberships (15 minute TTL)
const groupMembershipCache = new Map();
const CACHE_TTL = 15 * 60 * 1000; // 15 minutes

  console.log('✅ Google Groups permissions integration loaded');
  console.log('📋 Building groups configured:', Object.keys(BUILDING_GROUPS).join(', '));
  console.log('👑 Admin group:', ADMIN_GROUP);

// SSE Connection Management
const connectedDevices = new Map(); // deviceId -> { response, connectedAt, lastPing }

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Session configuration
app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: true,
  cookie: {
    secure: false, // Set to true in production with HTTPS
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
    httpOnly: true
  }
}));

// Passport configuration
passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: "/auth/google/callback"
  },
  async (accessToken, refreshToken, profile, done) => {
    try {
      // Check if user email is from Orono Public Schools domain
      const email = profile.emails[0].value;
      if (email.endsWith('@orono.k12.mn.us')) {
        console.log(`Authorized login: ${email}`);
        return done(null, profile);
      } else {
        console.log(`Unauthorized login attempt: ${email}`);
        return done(null, false, { message: 'Unauthorized domain' });
      }
    } catch (error) {
      return done(error, null);
    }
  }
));

passport.serializeUser((user, done) => {
  done(null, user);
});

passport.deserializeUser((user, done) => {
  done(null, user);
});

// Initialize Passport
app.use(passport.initialize());
app.use(passport.session());

// Authentication middleware
/**
 * Enhanced authentication middleware with building permissions
 */
async function requireAuthWithPermissions(req, res, next) {
  console.log('Auth check with permissions - isAuthenticated:', req.isAuthenticated());
  
  if (!req.isAuthenticated()) {
    console.log('User not authenticated, redirecting to login');
    // Store the original URL they were trying to access
    req.session.returnTo = req.originalUrl;
    // Redirect them to the Google authentication page
    return res.redirect('/auth/google');

  }

  try {
    // Get user's building permissions
    const userEmail = req.user.emails[0].value;
    req.userPermissions = await getUserBuildingPermissions(userEmail);
    
    // Check if user has any signage access
    if (req.userPermissions.level === 'none') {
      console.log(`❌ Access denied for ${userEmail} - not in any signage group`);
      return res.status(403).send(`
        <html>
          <head><title>Access Denied</title></head>
          <body style="font-family: Arial; text-align: center; margin-top: 100px;">
            <h1>Access Denied</h1>
            <p>You must be a member of a digital signage group to access this interface.</p>
            <p>Please contact your IT administrator to request access.</p>
            <p>Your email: <strong>${userEmail}</strong></p>
            <br>
            <a href="/auth/logout" style="color: #666;">← Logout</a>
          </body>
        </html>
      `);
    }

    console.log(`✅ Access granted: ${userEmail} (${req.userPermissions.level} level, buildings: ${req.userPermissions.buildings.join(', ')})`);
    next();
  } catch (error) {
    console.error('Permission check error:', error);
    res.status(500).json({ error: 'Authentication error' });
  }
}

/**
 * Filter devices based on user's building permissions
 */
function filterDevicesByPermissions(devices, userPermissions) {
  if (userPermissions.level === 'district') {
    return devices; // District admin sees all
  }
  
  return devices.filter(device => 
    userPermissions.buildings.includes(device.building)
  );
}

/**
 * Filter alerts based on user's building permissions
 */
function filterAlertsByPermissions(alerts, userPermissions) {
  if (userPermissions.level === 'district') {
    return alerts; // District admin sees all
  }
  
  // For building-level admins, show alerts that target any of their buildings
  // OR alerts that are for everyone (i.e., have no specific buildings assigned).
  return alerts.filter(alert => {
    const alertBuildings = Array.isArray(alert.buildings) ? alert.buildings : [];

    // If an alert has no buildings, it's considered global and should be seen by everyone.
    if (alertBuildings.length === 0) {
      return true;
    }

    // Otherwise, check if the user has access to at least one of the alert's target buildings.
    return alertBuildings.some(buildingCode =>
      userPermissions.buildings.includes(buildingCode)
    );
  });
}

/**
 * Check if user can access a specific building
 */
function canAccessBuilding(userPermissions, building) {
  return userPermissions.buildings.includes(building);
}


// Fetch and parse athletic schedule from Arbiter iCal feed
async function fetchSchedule() {
    try {
        console.log('📅 Fetching schedule from Arbiter iCal feed...');
        const events = await ical.async.fromURL(ICAL_FEED_URL);

        const schedule = Object.values(events)
            .filter(event => event.type === 'VEVENT')
            .map(event => {
                const startDate = new Date(event.start);
                const endDate = new Date(event.end);

                return {
                    id: event.uid,
                    title: event.summary || 'Untitled Event',
                    start: event.start,
                    end: event.end,
                    startISO: startDate.toISOString(),
                    endISO: endDate.toISOString(),
                    location: event.location || '',
                    description: event.description || '',
                    isAllDay: !event.start.getHours && !event.start.getMinutes,
                    dateDisplay: startDate.toLocaleDateString('en-US', {
                        weekday: 'short',
                        month: 'short',
                        day: 'numeric',
                        year: 'numeric'
                    }),
                    timeDisplay: event.start.getHours ? startDate.toLocaleTimeString('en-US', {
                        hour: 'numeric',
                        minute: '2-digit',
                        hour12: true
                    }) : 'All Day'
                };
            })
            .sort((a, b) => new Date(a.start) - new Date(b.start));

        console.log(`✅ Successfully fetched ${schedule.length} events from schedule`);
        return schedule;

    } catch (error) {
        console.error('❌ Error fetching schedule:', error);
        throw error;
    }
}

async function fetchBoundSchedule() {
    try {
        console.log('📅 Fetching schedule from Bound iCal feed...');
        const events = await ical.async.fromURL(BOUND_ICAL_FEED_URL);

        const schedule = Object.values(events)
            .filter(event => {
                if (event.type !== 'VEVENT') return false;
                // Filter out cancelled events
                if (event.status === 'CANCELLED') return false;
                return true;
            })

            .map(event => {
                const summary = typeof event.summary === 'object'
                    ? event.summary.val
                    : (event.summary || '');

                // Parse sport, gender, and level from SUMMARY
                // Format: "Girls Golf: Burl Oaks Invitational (Varsity)"
                //         "Baseball: Orono vs Delano (Varsity)"
                const sportLevelMatch = summary.match(/^(.+?):\s*.+\(([^)]+)\)\s*$/);
                const rawSport = sportLevelMatch ? sportLevelMatch[1].trim() : summary;
                const level    = sportLevelMatch ? sportLevelMatch[2].trim() : '';

                const IMPLICIT_GENDER = {
                    'softball':   'Girls',
                    'wrestling':  'Boys',
                    'football':   'Boys',
                    'baseball':   'Boys',
                    'gymnastics': 'Girls',
                };

                let gender = '';
                let sport  = rawSport;
                if (/^girls\s+/i.test(rawSport)) {
                    gender = 'Girls';
                    sport  = rawSport.replace(/^girls\s+/i, '').trim();
                } else if (/^boys\s+/i.test(rawSport)) {
                    gender = 'Boys';
                    sport  = rawSport.replace(/^boys\s+/i, '').trim();
                }

                const location = (event.location || '').trim() || 'Location TBD';

                // Home/away and opponent — unchanged
                let opponent       = '';
                let homeAway       = 'home';
                let isInvitational = false;

                const matchupMatch = summary.match(/^[^:]+:\s*(.+?)\s*\([^)]*\)\s*$/);
                const matchup = matchupMatch ? matchupMatch[1].trim() : '';

                const vsMatch = matchup.match(/^(.+?)\s+vs\s+(.+)$/i);
                if (vsMatch) {
                    const left  = vsMatch[1].trim();
                    const right = vsMatch[2].trim();
                    if (/orono/i.test(left)) {
                        homeAway = 'away';
                        opponent = right;
                    } else {
                        homeAway = 'home';
                        opponent = left;
                    }
                } else if (matchup) {
                    isInvitational = true;
                    opponent = matchup;
                    // For invitationals/meets, infer home/away from location
                    if (/orono/i.test(location)) {
                        homeAway = 'home';
                    } else {
                        homeAway = 'away';
                    }
                }

                // Fix: node-ical doesn't expose event.dtstart as a key —
                // use the dateOnly property on event.start instead
                const isAllDay  = event.start.dateOnly === true;
                const startDate = new Date(event.start);

                return {
                    id:            event.uid,
                    sport:         sport,
                    level:         level,
                    gender:        gender,
                    opponent:      opponent,
                    homeAway:      homeAway,
                    isInvitational: isInvitational,
                    location:      location,
                    start:         event.start,
                    startISO:      startDate.toISOString(),
                    isAllDay:      isAllDay,
                    dateDisplay:   startDate.toLocaleDateString('en-US', {
                                      timeZone: 'America/Chicago',
                                      weekday:  'short',
                                      month:    'short',
                                      day:      'numeric',
                                      year:     'numeric'
                                  }),
                    timeDisplay:   isAllDay ? 'All Day' : startDate.toLocaleTimeString('en-US', {
                                      timeZone: 'America/Chicago',
                                      hour:     'numeric',
                                      minute:   '2-digit',
                                      hour12:   true
               })
                };
            })
            .sort((a, b) => new Date(a.start) - new Date(b.start));

        console.log(`✅ Successfully fetched ${schedule.length} events from Bound`);
        return schedule;

    } catch (error) {
        console.error('❌ Error fetching Bound schedule:', error);
        throw error;
    }
}


// Clear group membership cache periodically (every hour)
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of groupMembershipCache.entries()) {
    if (now - value.timestamp > CACHE_TTL) {
      groupMembershipCache.delete(key);
    }
  }
}, 60 * 60 * 1000); // 1 hour


// Authentication routes
app.get('/auth/google', (req, res, next) => {
  // If a returnTo is not already set in the session (e.g., by a protected route),
  // it means the user likely clicked a direct login link (like on the homepage).
  // In this case, we'll default to sending them to the admin page after login,
  // which is the most common destination.
  if (!req.session.returnTo) {
    req.session.returnTo = '/admin';
  }
  
  // Now, proceed with the standard Google authentication flow.
  passport.authenticate('google', { scope: ['profile', 'email'] })(req, res, next);
});

app.get('/auth/google/callback',
  passport.authenticate('google', {
    failureRedirect: '/admin/login-failed.html',
    failureMessage: true
  }),
  (req, res) => {
    console.log('OAuth callback successful for:', req.user.emails[0].value);

    // After a successful login, we need to redirect the user.
    // We prioritize the `returnTo` URL stored in the session, which is set
    // when they try to access a protected page like `/admin` before logging in.
    // If `returnTo` is not set (e.g., they clicked a generic "Login" button),
    // we default to sending them to the admin dashboard, not the homepage.
    const returnTo = req.session.returnTo || '/admin';
    delete req.session.returnTo;

    res.redirect(returnTo);
  }
);

app.get('/auth/logout', (req, res) => {
  req.logout((err) => {
    if (err) {
      console.error('Logout error:', err);
    }
    // Always redirect to homepage after logout
    res.redirect('/');
  });
});


// ============================================================================
// ATHLETIC SCHEDULE API ENDPOINTS
// ============================================================================

// Get all schedule events (with caching)
app.get('/api/schedule', async (req, res) => {
    try {
        const now = Date.now();

        // Check if cache is still valid
        if (scheduleCache.data && scheduleCache.timestamp &&
            (now - scheduleCache.timestamp < SCHEDULE_CACHE_DURATION)) {
            console.log('📅 Serving schedule from cache');
            return res.json({
                success: true,
                cached: true,
                cacheAge: Math.round((now - scheduleCache.timestamp) / 1000 / 60),
                events: scheduleCache.data
            });
        }

        // Cache is stale or doesn't exist, fetch fresh data
        const schedule = await fetchSchedule();

        // Update cache
        scheduleCache = {
            data: schedule,
            timestamp: now
        };

        res.json({
            success: true,
            cached: false,
            events: schedule
        });

    } catch (error) {
        console.error('❌ Schedule API error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch schedule',
            message: error.message
        });
    }
});

// Get only upcoming events
app.get('/api/schedule/upcoming', async (req, res) => {
    try {
        const now = Date.now();

        // Get schedule (from cache or fresh)
        if (!scheduleCache.data || !scheduleCache.timestamp ||
            (now - scheduleCache.timestamp >= SCHEDULE_CACHE_DURATION)) {
            scheduleCache = {
                data: await fetchSchedule(),
                timestamp: now
            };
        }

        // Filter to only upcoming events
        const upcoming = scheduleCache.data.filter(event =>
            new Date(event.start) >= new Date()
        );

        // Optional: limit to next N events
        const limit = parseInt(req.query.limit) || upcoming.length;

        res.json({
            success: true,
            events: upcoming.slice(0, limit)
        });

    } catch (error) {
        console.error('❌ Upcoming schedule API error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch upcoming schedule',
            message: error.message
        });
    }
});

// Manual refresh endpoint (for testing)
app.post('/api/schedule/refresh', async (req, res) => {
    try {
        console.log('🔄 Manual schedule refresh requested');
        const schedule = await fetchSchedule();

        scheduleCache = {
            data: schedule,
            timestamp: Date.now()
        };

        res.json({
            success: true,
            message: 'Schedule cache refreshed',
            eventCount: schedule.length
        });

    } catch (error) {
        console.error('❌ Schedule refresh error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to refresh schedule',
            message: error.message
        });
    }
});

// ============================================================================
// BOUND ATHLETIC SCHEDULE API ENDPOINTS
// ============================================================================

app.get('/api/schedule/bound', async (req, res) => {
    try {
        const now = Date.now();
        if (boundScheduleCache.data && boundScheduleCache.timestamp &&
            (now - boundScheduleCache.timestamp < SCHEDULE_CACHE_DURATION)) {
            console.log('📅 Serving Bound schedule from cache');
            return res.json({
                success: true,
                cached: true,
                cacheAge: Math.round((now - boundScheduleCache.timestamp) / 1000 / 60),
                events: boundScheduleCache.data
            });
        }
        const schedule = await fetchBoundSchedule();
        boundScheduleCache = { data: schedule, timestamp: now };
        res.json({ success: true, cached: false, events: schedule });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to fetch Bound schedule', message: error.message });
    }
});

app.get('/api/schedule/bound/upcoming', async (req, res) => {
    try {
        const now = Date.now();
        if (!boundScheduleCache.data || !boundScheduleCache.timestamp ||
            (now - boundScheduleCache.timestamp >= SCHEDULE_CACHE_DURATION)) {
            boundScheduleCache = { data: await fetchBoundSchedule(), timestamp: now };
        }

        const today = new Date();
        const days = parseInt(req.query.days) || 30;
        const cutoff = new Date();
        cutoff.setDate(today.getDate() + days);

        const upcoming = boundScheduleCache.data.filter(event => {
            const eventDate = new Date(event.start);
            return eventDate >= today && eventDate <= cutoff;
        });

        res.json({ success: true, events: upcoming });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to fetch upcoming Bound schedule', message: error.message });
    }
});

app.post('/api/schedule/bound/refresh', async (req, res) => {
    try {
        console.log('🔄 Manual Bound schedule refresh requested');
        const schedule = await fetchBoundSchedule();
        boundScheduleCache = { data: schedule, timestamp: Date.now() };
        res.json({ success: true, message: 'Bound schedule cache refreshed', eventCount: schedule.length });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to refresh Bound schedule', message: error.message });
    }
});

// ==================== SSE IMPLEMENTATION ====================

// SSE endpoint for real-time device communication
app.get('/api/device/:deviceId/events', (req, res) => {
  const deviceId = req.params.deviceId;
  
  console.log(`🔌 SSE connection request from device: ${deviceId}`);
  
  // Set up SSE headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*', // Adjust for your domain if needed
    'Access-Control-Allow-Headers': 'Cache-Control'
  });
  
  // Send initial connection confirmation
  res.write(`data: ${JSON.stringify({
    type: 'connected',
    message: 'SSE connection established',
    deviceId: deviceId,
    timestamp: Date.now()
  })}\n\n`);
  
  // Store this connection
  connectedDevices.set(deviceId, {
    response: res,
    connectedAt: Date.now(),
    lastPing: Date.now()
  });
  
  console.log(`📡 Device ${deviceId} connected via SSE. Total connections: ${connectedDevices.size}`);
  
  // Clean up when connection closes
  req.on('close', () => {
    connectedDevices.delete(deviceId);
    console.log(`📴 Device ${deviceId} disconnected from SSE. Remaining connections: ${connectedDevices.size}`);
  });
  
  req.on('error', (err) => {
    console.log(`❌ SSE error for device ${deviceId}:`, err.message);
    connectedDevices.delete(deviceId);
  });
});

// Push function - send data to specific device
function pushToDevice(deviceId, data) {
  const connection = connectedDevices.get(deviceId);
  if (connection && connection.response) {
    try {
      const message = JSON.stringify({
        ...data,
        timestamp: Date.now(),
        deviceId: deviceId
      });
      
      connection.response.write(`data: ${message}\n\n`);
      connection.lastPing = Date.now();
      
      console.log(`📤 Pushed to device ${deviceId}:`, data.type);
      return true;
    } catch (err) {
      console.log(`❌ Failed to push to device ${deviceId}:`, err.message);
      connectedDevices.delete(deviceId);
      return false;
    }
  }
  console.log(`⚠️  Device ${deviceId} not connected for push`);
  return false;
}

// Push function - send data to multiple specific devices
function pushToDevices(deviceIds, data) {
  const results = deviceIds.map(deviceId => ({
    deviceId,
    success: pushToDevice(deviceId, data)
  }));
  
  const successful = results.filter(r => r.success).length;
  console.log(`📤 Pushed to ${successful}/${deviceIds.length} devices`);
  
  return results;
}

// Push function - send data to devices in specific buildings
function pushToBuilding(buildingCode, data) {
  // Get devices for this building from current sheet data
  fetchGoogleSheet()
    .then(rows => {
      const devices = parseSheetData(rows);
      const buildingDevices = devices
        .filter(device => device.building === buildingCode)
        .map(device => device.deviceId);
      
      if (buildingDevices.length > 0) {
        console.log(`🏢 Pushing to ${buildingDevices.length} devices in building ${buildingCode}`);
        return pushToDevices(buildingDevices, data);
      } else {
        console.log(`⚠️  No devices found for building ${buildingCode}`);
        return [];
      }
    })
    .catch(err => {
      console.error(`❌ Error getting devices for building ${buildingCode}:`, err.message);
      return [];
    });
}

// Push function - send data to all connected devices
function pushToAllDevices(data) {
  const deviceIds = Array.from(connectedDevices.keys());
  console.log(`📡 Pushing to all ${deviceIds.length} connected devices`);
  
  return pushToDevices(deviceIds, data);
}

// Helper function - get list of connected devices
function getConnectedDevices() {
  return Array.from(connectedDevices.keys());
}

// Helper function - get connection info
function getConnectionInfo() {
  const connections = {};
  connectedDevices.forEach((connection, deviceId) => {
    connections[deviceId] = {
      connectedAt: connection.connectedAt,
      lastPing: connection.lastPing,
      connectedFor: Date.now() - connection.connectedAt
    };
  });
  return connections;
}

// ==================== SSE ADMIN API ROUTES ====================

// SSE status endpoint for admin
app.get('/api/admin/sse/status', requireAuthWithPermissions, (req, res) => {
  res.json({
    connectedDevices: getConnectedDevices(),
    totalConnections: connectedDevices.size,
    connectionInfo: getConnectionInfo()
  });
});

// Test push to specific device
app.post('/api/admin/sse/test-push/:deviceId', requireAuthWithPermissions, (req, res) => {
  const deviceId = req.params.deviceId;
  const success = pushToDevice(deviceId, {
    type: 'test',
    message: 'This is a test push from the admin interface',
    testData: req.body
  });
  
  res.json({
    success,
    deviceId,
    message: success ? 'Push sent successfully' : 'Device not connected'
  });
});

// Test push to all devices
app.post('/api/admin/sse/test-push-all', requireAuthWithPermissions, (req, res) => {
  const results = pushToAllDevices({
    type: 'test',
    message: 'This is a test push to all devices from admin interface',
    testData: req.body
  });
  
  res.json({
    success: true,
    results,
    totalDevices: results.length,
    successfulPushes: results.filter(r => r.success).length
  });
});

// Push refresh to a single device
app.post('/api/admin/push/refresh-one/:deviceId', requireAuthWithPermissions, (req, res) => {
  try {
    const { deviceId } = req.params;
    const success = pushToDevice(deviceId, { type: 'refresh' });
    
    res.json({
      success,
      message: success 
        ? `Refresh signal sent to ${deviceId}` 
        : `Device ${deviceId} not connected via SSE.`
    });

  } catch (error) {
    console.error(`Error pushing refresh to ${req.params.deviceId}:`, error);
    res.status(500).json({ error: error.message });
  }
});

// Push refresh to specific devices
app.post('/api/admin/push/refresh', requireAuthWithPermissions, (req, res) => {
  try {
    const { deviceIds } = req.body;
    const results = pushToDevices(deviceIds, { type: 'refresh' });
    
    res.json({
      success: true,
      results: results,
      pushed: results.filter(r => r.success).length,
      failed: results.filter(r => !r.success).length
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Push refresh to all devices
app.post('/api/admin/push/refresh-all', requireAuthWithPermissions, (req, res) => {
  try {
    const results = pushToAllDevices({ type: 'refresh' });
    res.json({ 
      success: true, 
      devicesNotified: results.filter(r => r.success).length,
      totalDevices: results.length
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== END SSE IMPLEMENTATION ====================

// New: SSE Heartbeat to keep connections alive and prevent timeouts.
// This sends a small "ping" message to every connected client periodically.
// This prevents the server, or any intermediate proxies/firewalls, from
// thinking the connection is idle and closing it.
setInterval(() => {
  const data = { type: 'ping', timestamp: Date.now() };
  const message = `data: ${JSON.stringify(data)}\n\n`;
  
  connectedDevices.forEach((connection, deviceId) => {
    try {
      // Write the ping message to the client
      connection.response.write(message);
      // Update the last ping time to prevent our own cleanup from removing it
      connection.lastPing = Date.now();
    } catch (err) {
      console.error(`❌ Error sending heartbeat to ${deviceId}, removing connection.`, err.message);
      connectedDevices.delete(deviceId);
    }
  });
}, 30000); // Send a ping every 30 seconds

// Periodic cleanup of stale SSE connections
setInterval(() => {
  const now = Date.now();
  const staleTimeout = 5 * 60 * 1000; // 5 minutes
  
  connectedDevices.forEach((connection, deviceId) => {
    if (now - connection.lastPing > staleTimeout) {
      console.log(`🧹 Removing stale SSE connection for device ${deviceId}`);
      connectedDevices.delete(deviceId);
    }
  });
}, 60000); // Check every minute

// Google Sheets helper functions
let auth = null;
let sheets = null;
let slidesApi = null;

// Initialize Google Sheets API
async function initializeGoogleApis() {
  try {
    const serviceAccountEmail = process.env.GOOGLE_SERVICE_ACCOUNT_CLIENT_EMAIL;
    const serviceAccountKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY;

    if (serviceAccountEmail && serviceAccountKey) {
      console.log('🔄 Attempting to initialize Google APIs with service account...');
      // Initialize service account - simplified approach
      try {
        //const serviceAccountPath = './service-account-key.json';
        const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
        auth = new google.auth.GoogleAuth({
          keyFile: serviceAccountPath,
          scopes: ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/presentations.readonly'],
        });

        sheets = google.sheets({ version: 'v4', auth });
        slidesApi = google.slides({ version: 'v1', auth });
        console.log('✅ Google Sheets & Slides APIs initialized successfully with service account');
      } catch (authError) {
        console.error('❌ Service account authentication failed:', authError.message);
        sheets = null;
      }
    } else {
      console.log('ℹ️  No service account configured, using manual mode');
      sheets = null;
    }
  } catch (error) {
    console.error('❌ Failed to initialize Google Sheets API:', error.message);
    console.log('ℹ️  Falling back to public API mode');
    sheets = null;
  }
}

async function fetchGoogleSheet() {
  const sheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = 'Displays';  // Keep this for now

  // If service account is available, use it for an authenticated read to avoid caching delays.
  if (sheets) {
    try {
      const response = await sheets.spreadsheets.values.get({
        spreadsheetId: sheetId,
        range: sheetName,
      });
      return response.data.values || [];
    } catch (error) {
      console.error(`Authenticated read for '${sheetName}' failed, falling back to public API. Error: ${error.message}`);
      // Fallback to public API key if authenticated read fails for some reason
    }
  }

  // Fallback to public API key
  console.log(`Falling back to public API key for reading '${sheetName}' sheet.`);
  const apiKey = process.env.GOOGLE_API_KEY;
  const response = await axios.get(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${sheetName}?key=${apiKey}`
  );

  return response.data.values || [];
}

// ==================== DEVICE SHEET WRITERS (header-driven) ====================
// Columns are located by header name, so their position in the sheet does not
// matter and new columns (e.g. deviceType) only need a header plus a default here.

const DEVICE_TYPES = ['pi', 'webos', 'virtual'];

// Values used when a NEW device is added and the caller did not supply one.
const DEVICE_DEFAULTS = {
  template: 'standard',
  theme: 'default',
  refreshInterval: 15,
  presentationDuration: 600,
  rotationItemDuration: 15,
  scrollSpeed: 1.0,
  autoScroll: true,
  active: false,
  deviceType: 'pi',
};

// 1 -> A, 26 -> Z, 27 -> AA
function columnLetter(n) {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// Turn a { header: value } object into a row array in the sheet's header order.
function deviceObjectToRow(headers, obj) {
  return headers.map(h => {
    const v = obj[h];
    if (v === undefined || v === null) return '';
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    return v;
  });
}

// The admin form calls the display name "name"; the sheet header is "displayname".
function normalizeDeviceInput(input) {
  const out = { ...input };
  if (out.name !== undefined && out.displayname === undefined) {
    out.displayname = out.name;
  }
  if (out.deviceType !== undefined && out.deviceType !== null && out.deviceType !== '') {
    out.deviceType = String(out.deviceType).toLowerCase();
    if (!DEVICE_TYPES.includes(out.deviceType)) {
      throw new Error(`Invalid deviceType "${out.deviceType}". Use one of: ${DEVICE_TYPES.join(', ')}`);
    }
  }
  return out;
}

async function addDeviceToSheet(deviceData) {
  if (!sheets) {
    throw new Error('Google Sheets API not initialized with service account');
  }

  const sheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = 'Displays';  // Keep this for now

  const currentData = await fetchGoogleSheet();
  const headers = currentData[0] || [];
  if (!headers.includes('deviceId')) {
    throw new Error('deviceId column not found in sheet');
  }
  const nextRow = currentData.length + 1;

  // Defaults first, then whatever the caller supplied (blank/null falls back to the default).
  const input = normalizeDeviceInput(deviceData);
  const merged = { ...DEVICE_DEFAULTS };
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== null && v !== '') merged[k] = v;
    else if (!(k in DEVICE_DEFAULTS)) merged[k] = '';
  }

  const request = {
    spreadsheetId: sheetId,
    range: `${sheetName}!A${nextRow}:${columnLetter(headers.length)}${nextRow}`,
    valueInputOption: 'RAW',
    resource: {
      values: [deviceObjectToRow(headers, merged)]
    }
  };

  const response = await sheets.spreadsheets.values.update(request);
  return response;
}

async function updateDeviceInSheet(deviceId, deviceData) {
  if (!sheets) {
    throw new Error('Google Sheets API not initialized with service account');
  }

  const sheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = 'Displays';  // Keep this for now

  const currentData = await fetchGoogleSheet();
  const headers = currentData[0] || [];
  const deviceIdCol = headers.indexOf('deviceId');

  if (deviceIdCol === -1) {
    throw new Error('deviceId column not found in sheet');
  }

  let targetRow = -1;
  for (let i = 1; i < currentData.length; i++) {
    if (currentData[i][deviceIdCol] === deviceId) {
      targetRow = i + 1; // +1 because sheets are 1-indexed
      break;
    }
  }

  if (targetRow === -1) {
    throw new Error(`Device ${deviceId} not found in sheet`);
  }

  // Start from the existing row so columns the caller did not send are preserved.
  const existing = {};
  headers.forEach((header, index) => {
    existing[header] = currentData[targetRow - 1][index] ?? '';
  });

  // Only fields the caller actually sent (not undefined/null) overwrite the existing values.
  const input = normalizeDeviceInput(deviceData);
  const merged = { ...existing };
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== null) merged[k] = v;
  }
  merged.deviceId = deviceId; // never let an update rename the row

  const request = {
    spreadsheetId: sheetId,
    range: `${sheetName}!A${targetRow}:${columnLetter(headers.length)}${targetRow}`,
    valueInputOption: 'RAW',
    resource: {
      values: [deviceObjectToRow(headers, merged)]
    }
  };

  const response = await sheets.spreadsheets.values.update(request);
  return response;
}

async function deleteDeviceFromSheet(deviceId) {
  if (!sheets) {
    throw new Error('Google Sheets API not initialized with service account');
  }

  const sheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = 'Displays';

  // Get current data to find the row to delete
  const currentData = await fetchGoogleSheet();
  const headers = currentData[0];
  const deviceIdCol = headers.indexOf('deviceId');

  if (deviceIdCol === -1) {
    throw new Error('deviceId column not found in sheet');
  }

  // Find the row with this deviceId
  let targetRow = -1;
  for (let i = 1; i < currentData.length; i++) {
    if (currentData[i][deviceIdCol] === deviceId) {
      targetRow = i; // 0-indexed for the delete operation
      break;
    }
  }

  if (targetRow === -1) {
    throw new Error(`Device ${deviceId} not found in sheet`);
  }

  // Dynamically find the sheetId (gid) to make deletion robust
  const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  const sheet = spreadsheet.data.sheets.find(s => s.properties.title === sheetName);
  if (!sheet) {
    throw new Error(`Sheet with name "${sheetName}" not found.`);
  }
  const gid = sheet.properties.sheetId;

  // Delete the row
  const request = {
    spreadsheetId: sheetId,
 	   resource: {
      requests: [{
        deleteDimension: {
          range: {
            sheetId: gid, // Use dynamic GID
            dimension: 'ROWS',
            startIndex: targetRow,
            endIndex: targetRow + 1
          }
        }
      }]
    }
  };

  const response = await sheets.spreadsheets.batchUpdate(request);
  return response;
}

// ==================== ALERT HELPER FUNCTIONS ====================

// Fetch alerts from Google Sheets
async function fetchAlertsSheet() {
  const sheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = 'Alerts';

  // If service account is available, use it for an authenticated read to avoid caching delays.
  if (sheets) {
    try {
      const response = await sheets.spreadsheets.values.get({
        spreadsheetId: sheetId,
        range: sheetName,
      });
      return response.data.values || [];
    } catch (error) {
      console.error(`Authenticated read for '${sheetName}' failed, falling back to public API. Error: ${error.message}`);
      // Fallback to public API key if authenticated read fails for some reason
    }
  }

  // If service account fails or isn't configured, fall back to public API key.
  // This will now throw an error if the sheet is not found or not public, which is
  // the desired behavior for the admin panel to report issues correctly.
  console.log(`Falling back to public API key for reading '${sheetName}' sheet.`);
  const apiKey = process.env.GOOGLE_API_KEY;
  const response = await axios.get(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${sheetName}?key=${apiKey}`
  );
  return response.data.values || [];
}

// Parse alerts data and filter for active alerts
function parseAlertsData(rows, { includePending = false } = {}) {
  if (rows.length === 0) return [];

  const headers = rows[0];
  const alerts = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const alert = {};

    headers.forEach((header, index) => {
      alert[header] = row[index] || '';
    });

    // Normalize alertId vs alertID from sheet to ensure consistency for client-side code.
    // This handles cases where the sheet header might be 'alertID'.
    if (alert.alertID && !alert.alertId) {
      alert.alertId = alert.alertID;
      delete alert.alertID;
    }

    // Only include active alerts that haven't expired
    if (alert.active === 'TRUE' || alert.active === true) {
      // Check expiration
      if (alert.expires && alert.expires !== '') {
        const expirationDate = new Date(alert.expires);
        if (expirationDate <= new Date()) {
          continue; // Skip expired alerts
        }
      }

      // Check start time
      if (alert.starts && alert.starts !== '') {
        const startDate = new Date(alert.starts);
        if (!isNaN(startDate) && startDate > new Date()) {
          if (!includePending) continue; // Not started yet
          alert.isPending = true;
        }
      }

      // Parse buildings into an array
      if (alert.buildings && typeof alert.buildings === 'string') {
        // Split and filter out any empty strings that result from trailing commas etc.
        alert.buildings = alert.buildings.split(',').map(b => b.trim()).filter(Boolean);
      } else {
        alert.buildings = [];
      }

      alerts.push(alert);
    }
  }

  return alerts;
}

// Parse all alerts for the admin interface (does not filter by active/expired)
function parseAllAlertsDataForAdmin(rows) {
  if (!rows || rows.length < 2) return [];

  const headers = rows[0];
  const alerts = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.length === 0) continue; // Skip empty rows

    const alert = {};
    headers.forEach((header, index) => {
      alert[header] = row[index] || '';
    });

    // Normalize alertId vs alertID from sheet to ensure consistency
    if (alert.alertID && !alert.alertId) {
      alert.alertId = alert.alertID;
      delete alert.alertID;
    }

    // A row is considered a potential alert if it has a name OR an ID.
    // This is very lenient to ensure all potentially valid data is shown in the admin UI.
    if (alert.name || alert.alertId) {
      // Convert 'TRUE'/'FALSE' strings to booleans
      alert.active = (alert.active === 'TRUE' || alert.active === true);

      // Parse buildings into an array
      if (alert.buildings && typeof alert.buildings === 'string') {
        alert.buildings = alert.buildings.split(',').map(b => b.trim()).filter(Boolean);
      } else if (!Array.isArray(alert.buildings)) {
        alert.buildings = [];
      }
      alerts.push(alert);
    }
  }
  return alerts;
}

function getNextAlertChangeMs(alerts) {
  const now = Date.now();
  let next = null;
  for (const a of alerts) {
    for (const field of ['starts', 'expires']) {
      if (!a[field]) continue;
      const t = new Date(a[field]).getTime();
      if (!isNaN(t) && t > now && (next === null || t < next)) next = t;
    }
  }
  return next === null ? null : next - now;
}

function validateAlertTimes(starts, expires) {
  if (starts && expires && new Date(starts) >= new Date(expires)) {
    return 'Start time must be before the expiration time.';
  }
  return null;
}

// Get alerts for a specific building
function getAlertsForBuilding(alerts, building) {
  if (!building || !alerts || alerts.length === 0) return [];

  return alerts.filter(alert => {
    // An alert applies if its building list is empty (global alert for all buildings)
    // OR if its building list explicitly includes the device's building.
    const isGlobalAlert = !alert.buildings || alert.buildings.length === 0;
    const isTargeted = Array.isArray(alert.buildings) && alert.buildings.includes(building);
    return isGlobalAlert || isTargeted;
  }).sort((a, b) => {
      // Sort by priority: high > medium > low
      const priorityValues = { high: 3, medium: 2, low: 1 };
      const priorityA = a.priority ? a.priority.toLowerCase() : 'low';
      const priorityB = b.priority ? b.priority.toLowerCase() : 'low';
      return (priorityValues[priorityB] || 1) - (priorityValues[priorityA] || 1);
    });
}

// Add alert to Google Sheets
async function addAlertToSheet(alertData) {
  if (!sheets) {
    throw new Error('Google Sheets API not initialized with service account');
  }

  const sheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = 'Alerts';

  // Get headers to build the row correctly
  const currentData = await fetchAlertsSheet();
  const headers = currentData[0] || [];

  // Find the actual header used for alert IDs, case-insensitively.
  // Default to 'alertId' if not found, though it should exist.
  const alertIdHeader = headers.find(h => h.toLowerCase() === 'alertid') || 'alertId';


  // Generate alert ID
  const alertId = `alert${Date.now()}`;

  const defaults = {
    priority: 'Medium',
    active: 'TRUE',
  };

  const fullAlertData = {
    ...defaults,
    ...alertData,
    alertId,
    buildings: Array.isArray(alertData.buildings) ? alertData.buildings.join(',') : '',
  };

  // Add the generated ID to the data object using the correct header key from the sheet.
  fullAlertData[alertIdHeader] = alertId;

  // Now, map the data to the row using the sheet's headers. This will correctly find the ID.

  const rowData = headers.map(header => fullAlertData[header] || '');

  const request = {
    spreadsheetId: sheetId,
    range: sheetName, // Append to the sheet
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    resource: {
      values: [rowData]
    }
  };

  await sheets.spreadsheets.values.append(request);

  // Return the new alert data with the standardized 'alertId' key for the client.
  return { ...alertData, alertId };
}

// Update alert in Google Sheets
async function updateAlertInSheet(alertId, updates) {
  if (!sheets) {
    throw new Error('Google Sheets API not initialized with service account');
  }

  const sheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = 'Alerts';

  // Get current data to find the row to update
  const currentData = await fetchAlertsSheet();
  const headers = currentData[0] || [];
  // Find the column index for 'alertId' case-insensitively
  const alertIdCol = headers.findIndex(h => h.toLowerCase() === 'alertid');

  if (alertIdCol === -1) {
    throw new Error('alertId column not found in alerts sheet');
  }

  // Find the row with this alertId
  let targetRow = -1;
  for (let i = 1; i < currentData.length; i++) {
    if (currentData[i][alertIdCol] === alertId) {
      targetRow = i + 1; // +1 because sheets are 1-indexed
      break;
    }
  }

  if (targetRow === -1) {
    throw new Error(`Alert ${alertId} not found in sheet`);
  }

  // Get the existing row data as an object and merge with updates
  const existingRowObject = {};
  headers.forEach((header, index) => {
    existingRowObject[header] = currentData[targetRow - 1][index] || '';
  });

  // Prepare updates, ensuring correct types
  const processedUpdates = { ...updates };
  if (processedUpdates.buildings && Array.isArray(processedUpdates.buildings)) {
    processedUpdates.buildings = processedUpdates.buildings.join(',');
  }
  if (processedUpdates.active !== undefined) {
    processedUpdates.active = String(processedUpdates.active).toUpperCase();
  }

  const updatedData = { ...existingRowObject, ...processedUpdates };
  const rowData = headers.map(header => updatedData[header] || '');

  // Update the row
  const request = {
    spreadsheetId: sheetId,
    // Dynamically calculate the range based on number of headers
    range: `${sheetName}!A${targetRow}:${String.fromCharCode(65 + headers.length - 1)}${targetRow}`,
    valueInputOption: 'RAW',
    resource: {
      values: [rowData]
    }
  };

  const response = await sheets.spreadsheets.values.update(request);
  return response;
}

// Delete alert from Google Sheets
async function deleteAlertFromSheet(alertId) {
  if (!sheets) {
    throw new Error('Google Sheets API not initialized with service account');
  }

  const sheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = 'Alerts';

  // Get current data to find the row to delete
  const currentData = await fetchAlertsSheet();
  const headers = currentData[0];
  // Find the column index for 'alertId' case-insensitively
  const alertIdCol = headers.findIndex(h => h.toLowerCase() === 'alertid');

  if (alertIdCol === -1) {
    throw new Error('alertId column not found in alerts sheet');
  }

  // Find the row with this alertId
  let targetRow = -1;
  for (let i = 1; i < currentData.length; i++) {
    if (currentData[i][alertIdCol] === alertId) {
      targetRow = i; // 0-indexed for the delete operation
      break;
    }
  }

  if (targetRow === -1) {
    throw new Error(`Alert ${alertId} not found in sheet`);
  }

  // Dynamically find the sheetId (gid) to make deletion robust
  const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  const sheet = spreadsheet.data.sheets.find(s => s.properties.title === sheetName);
  if (!sheet) {
    throw new Error(`Sheet with name "${sheetName}" not found.`);
  }
  const gid = sheet.properties.sheetId;

  // Delete the row
  const request = {
    spreadsheetId: sheetId,
    resource: {
      requests: [{
        deleteDimension: {
          range: {
            sheetId: gid, // Use dynamic GID
            dimension: 'ROWS',
            startIndex: targetRow,
            endIndex: targetRow + 1
          }
        }
      }]
    }
  };

  const response = await sheets.spreadsheets.batchUpdate(request);
  return response;
}

// ==================== END ALERT FUNCTIONS ====================

/**
 * Get user's building permissions by checking Google Group memberships
 */
async function getUserBuildingPermissions(userEmail) {
  console.log(`🔍 Debug: Checking permissions for ${userEmail}`);
  const cacheKey = userEmail;
  const cached = groupMembershipCache.get(cacheKey);
  
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    console.log(`🔍 Debug: Using cached permissions for ${userEmail}`);
    return cached.permissions;
  }

  try {
  console.log(`🔍 Debug: Initializing JWT authentication for domain-wide delegation...`);
  
  // Use JWT authentication directly
  const { JWT } = require('google-auth-library');
  //const serviceAccount = require('./service-account-key.json');
  const serviceAccount = require(process.env.GOOGLE_APPLICATION_CREDENTIALS);

  const jwtClient = new JWT({
    email: serviceAccount.client_email,
    key: serviceAccount.private_key,
    scopes: [
      'https://www.googleapis.com/auth/admin.directory.group.member.readonly'
    ],
    subject: 'jason.woyak@orono.k12.mn.us'
  });

  await jwtClient.authorize();
  console.log(`✅ Debug: JWT client authorized successfully`);

  const directory = google.admin({ version: 'directory_v1', auth: jwtClient });
  console.log(`🔍 Debug: Directory API initialized, checking admin group...`);

    // Check if user is district admin first
    try {
      console.log(`🔍 Debug: Checking if ${userEmail} is in admin group: ${ADMIN_GROUP}`);
      const adminResult = await directory.members.get({
        groupKey: ADMIN_GROUP,
        memberKey: userEmail
      });
      console.log(`✅ Debug: User IS in admin group!`, adminResult.data);
      
      // User is district admin - has access to all buildings
      const permissions = {
        level: 'district',
        buildings: ['SE', 'IS', 'MS', 'HS', 'DC', 'DO', 'AC', 'AT'],
        isAdmin: true
      };
      
      groupMembershipCache.set(cacheKey, {
        permissions,
        timestamp: Date.now()
      });
      
      console.log(`✅ District admin access granted for: ${userEmail}`);
      return permissions;
    } catch (adminCheckError) {
      console.log(`🔍 Debug: User NOT in admin group. Error:`, adminCheckError.message);
      // User is not in admin group, check building-specific groups
    }

    const userBuildings = []

    // Check building-specific group memberships
    for (const [buildingCode, groupEmail] of Object.entries(BUILDING_GROUPS)) {
      try {
        console.log(`🔍 Debug: Checking if ${userEmail} is in ${buildingCode} group: ${groupEmail}`);
        const memberResult = await directory.members.get({
          groupKey: groupEmail,
          memberKey: userEmail
        });
        console.log(`✅ Debug: User IS in ${buildingCode} group!`);
        userBuildings.push(buildingCode);
      } catch (memberCheckError) {
        console.log(`🔍 Debug: User NOT in ${buildingCode} group. Error:`, memberCheckError.message);
      }
    }

    const permissions = userBuildings.length > 0 
      ? {
          level: 'building',
          buildings: userBuildings,
          isAdmin: false
        }
      : {
          level: 'none',
          buildings: [],
          isAdmin: false
        };

    // Cache the result
    groupMembershipCache.set(cacheKey, {
      permissions,
      timestamp: Date.now()
    });

    if (permissions.level === 'building') {
      console.log(`✅ Building admin access granted: ${userEmail} -> ${userBuildings.join(', ')}`);
    } else {
      console.log(`❌ No signage group access for: ${userEmail}`);
    }

    return permissions;

  } catch (error) {
    console.error('Error checking group memberships:', error);
    
    // Return no access on error, but log for debugging
    console.log(`⚠️  Falling back to no access for ${userEmail} due to error`);
    return {
      level: 'none',
      buildings: [],
      isAdmin: false
    };
  }
}

/**
 * Extract Google Slides presentation ID from various URL formats
 */
function extractSlideIdFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  
  const trimmedUrl = url.trim();
  if (!trimmedUrl) return null;
  
  // Handle different Google Slides URL formats
  const patterns = [
    /\/presentation\/d\/([a-zA-Z0-9-_]+)/,
    /\/presentation\/d\/([a-zA-Z0-9-_]+)\/edit/,
    /\/presentation\/d\/([a-zA-Z0-9-_]+)\/preview/,
    /\/presentation\/d\/([a-zA-Z0-9-_]+)\/embed/
  ];
  
  for (const pattern of patterns) {
    const match = trimmedUrl.match(pattern);
    if (match && match[1]) {
      return match[1];
    }
  }
  
  // If it looks like it's already just a presentation ID, return as-is
  if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmedUrl)) {
    return trimmedUrl;
  }
  
  return null;
}

/**
 * Process device configuration, converting presentation links to slide IDs
 */
function processDeviceConfig(rawConfig) {
    const config = { ...rawConfig };

    // 1. Prioritize a directly provided slideId.
    //    Clean it up in case it's a full URL pasted into the slideId field.
    if (config.slideId && config.slideId.includes('docs.google.com')) {
        const extractedId = extractSlideIdFromUrl(config.slideId);
        if (extractedId) {
            config.slideId = extractedId;
        }
    }

    // 2. If no slideId, try to derive it from presentationLink.
    if (!config.slideId && config.presentationLink) {
        const extractedId = extractSlideIdFromUrl(config.presentationLink);
        if (extractedId) {
            config.slideId = extractedId;
        }
    }

    return config;
}

// Ping monitoring functions
async function checkDeviceStatus(deviceId, ipAddress) {
  try {
    const result = await ping.promise.probe(ipAddress, {
      timeout: 3,
      extra: ['-c', '1'] // Send only 1 packet
    });

    return {
      deviceId,
      status: result.alive ? 'online' : 'offline',
      responseTime: result.time,
      lastChecked: new Date().toISOString(),
      ipAddress
    };
  } catch (error) {
    return {
      deviceId,
      status: 'offline',
      error: error.message,
      lastChecked: new Date().toISOString(),
      ipAddress
    };
  }
}

async function pingAllDevices() {
  console.log(`🏓 Pinging ${deviceIPs.size} devices...`);

  for (const [deviceId, ipAddress] of deviceIPs) {
    if (ipAddress && ipAddress !== '') {
      const status = await checkDeviceStatus(deviceId, ipAddress);
      deviceStatuses.set(deviceId, status);
      console.log(`📡 ${deviceId} (${ipAddress}): ${status.status}`);
    }
  }
}

// Function to update device IP mapping from Google Sheets
async function updateDeviceIPs() {
  try {
    const rows = await fetchGoogleSheet();
    const devices = parseSheetData(rows);

    // Clear and rebuild IP mapping
    deviceIPs.clear();

    devices.forEach(device => {
      if (device.deviceId && device.ipAddress) {
        deviceIPs.set(device.deviceId, device.ipAddress);
      }
    });

    console.log(`📋 Updated IP mapping for ${deviceIPs.size} devices`);
  } catch (error) {
    console.error('Error updating device IPs:', error);
  }
}

// UPDATED: Modify existing parseSheetData function to include alerts
function parseSheetData(rows) {
  if (rows.length === 0) return [];

  const headers = rows[0];
  const data = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const device = {};

    headers.forEach((header, index) => {
      device[header] = row[index] || '';
    });

        // Convert 'active' from string 'TRUE'/'FALSE' to a proper boolean.
    // This ensures client-side logic (like checking a box) works reliably.
    if (device.hasOwnProperty('active')) {
      device.active = (device.active === 'TRUE' || device.active === true);
    }

    // Normalize the display name. Prefer 'displayname', fall back to 'deviceId'.
    device.name = device.displayname || device.name || device.deviceId;

    // Get status from ping monitoring
    const pingStatus = deviceStatuses.get(device.deviceId);
    device.status = pingStatus ? pingStatus.status : 'unknown';
    device.lastSeen = pingStatus ? pingStatus.lastChecked : 'Never';
    device.responseTime = pingStatus ? pingStatus.responseTime : null;

    data.push(device);
  }

  return data;
}

// Test route to see if Express routing is working
app.get('/homepage-test', (req, res) => {
  console.log('Homepage test route hit!');
  res.sendFile(path.join(__dirname, 'homepage.html'));
});

// Digital signage display route (main application)
app.get('/', (req, res) => {
  console.log('=== ROOT ROUTE HIT ===');
  console.log('Query params:', req.query);
  console.log('URL:', req.url);

  const deviceId = req.query.deviceId;
  console.log('Device ID:', deviceId);

  // If deviceId is provided, show the digital signage display
  if (deviceId) {
    console.log(`Serving digital signage for device: ${deviceId}`);
        
    // Set cache-control headers to ensure the browser always loads the latest
    // version of the application's HTML and JavaScript logic.
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
    return;
  }

  // Otherwise show the homepage
  console.log('Serving homepage - no deviceId provided');
  console.log('Homepage path:', path.join(__dirname, 'homepage.html'));

  // Check if homepage file exists
  const homepagePath = path.join(__dirname, 'homepage.html');

  if (fs.existsSync(homepagePath)) {
    console.log('Homepage file exists, serving it');
    res.sendFile(homepagePath);
  } else {
    console.log('Homepage file NOT found!');
    res.send('<h1>Homepage file missing</h1><p>Expected at: ' + homepagePath + '</p>');
  }
});

// Device configuration API (UPDATED to include alerts)
app.get('/api/device-config/:deviceId', async (req, res) => {
  // Set cache-control headers to ensure the client always gets the latest config.
  // This prevents the browser from using a stale, cached version of the data.
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  try {
    const deviceId = req.params.deviceId;

    // Don't process requests for 'unknown' devices
    if (deviceId === 'unknown' || !deviceId) {
      return res.status(400).json({
        error: 'Invalid device ID',
        message: 'Please provide a valid device ID parameter'
      });
    }

    console.log(`Configuration request for device: ${deviceId}`);

    // Fetch data from both Google Sheets
    const [displayRows, alertRows] = await Promise.all([
      fetchGoogleSheet(),    // Displays sheet
      fetchAlertsSheet()     // Alerts sheet
    ]);

    const devices = parseSheetData(displayRows);
    const alerts = parseAlertsData(alertRows, { includePending: true });

    // Find device configuration
    const rawDeviceConfig = devices.find(device => device.deviceId === deviceId);
    
    if (rawDeviceConfig) {
      console.log(`Raw configuration found for device: ${deviceId}`);
      
      // Process the configuration to handle slide IDs from URLs
      const deviceConfig = processDeviceConfig(rawDeviceConfig);
      
      // Add building name to the config
      deviceConfig.buildingName = BUILDING_NAMES[deviceConfig.building] || deviceConfig.building;
            
      // Get alerts for this device's building (includes not-yet-started ones)
      const buildingAlerts = getAlertsForBuilding(alerts, deviceConfig.building);
      
      // Only alerts that have already started go to the device
      const deviceAlerts = buildingAlerts.filter(a => !a.isPending);
      deviceConfig.alerts = deviceAlerts;
      
      // Tells the device when to re-check for the next start/expiration
      deviceConfig.nextAlertChangeMs = getNextAlertChangeMs(buildingAlerts);
      
      console.log(`Found ${deviceAlerts.length} alerts for building: ${deviceConfig.building}, slideId: ${deviceConfig.slideId}`);
      
      res.json(deviceConfig);
    } else {
      console.log(`No configuration found for device: ${deviceId}, using defaults`);

      // Return default configuration with alerts (no building filter for defaults)
      const defaultConfig = {
        deviceId: deviceId,
        template: 'standard',
        theme: 'default',
        slideId: '1GoUyO62VVYj0U_L7MTf_yCD0LJauE_AInYZeHKXjL5I',
        refreshInterval: 15,
        location: 'Orono Public Schools',
        building: '',
        buildingName: 'Unconfigured Device',
        alerts: [], // No alerts for unconfigured devices
        nextAlertChangeMs: null,
        lastUpdated: new Date().toISOString()
      };

      res.json(defaultConfig);
    }
  } catch (error) {
    console.error('Error fetching device configuration:', error);

    // Return default configuration on error
    const defaultConfig = {
      deviceId: req.params.deviceId,
      template: 'standard',
      theme: 'default',
      slideId: '1GoUyO62VVYj0U_L7MTf_yCD0LJauE_AInYZeHKXjL5I',
      refreshInterval: 15,
      location: 'Orono Public Schools',
      building: '',
      buildingName: 'Error Loading Config',
      alerts: [],
      lastUpdated: new Date().toISOString(),
      error: 'Failed to load from Google Sheets'
    };

    res.json(defaultConfig);
  }
});

// API route to get current user info
app.get('/api/user', requireAuthWithPermissions, (req, res) => {
  res.json({
    name: req.user.displayName,
    email: req.user.emails[0].value,
    photo: req.user.photos[0].value,
    permissions: req.userPermissions,
    buildingNames: BUILDING_NAMES
  });
});

// Test admin authentication
app.get('/api/admin/test', requireAuthWithPermissions, (req, res) => {
  res.json({
    message: 'Admin authentication working',
    user: req.user.emails[0].value,
    timestamp: new Date().toISOString()
  });
});

// Debug session info
app.get('/debug/session', (req, res) => {
  res.json({
    isAuthenticated: req.isAuthenticated(),
    user: req.user ? req.user.emails[0].value : 'No user',
    session: req.session ? 'Session exists' : 'No session',
    sessionID: req.sessionID || 'No session ID'
  });
});

// Admin routes
app.get('/admin', requireAuthWithPermissions, (req, res) => {
  console.log('Admin route accessed by:', req.user.emails[0].value);
  res.sendFile(path.join(__dirname, 'admin', 'index.html'));
});

// Admin API routes
app.get('/api/admin/devices', requireAuthWithPermissions, async (req, res) => {
  try {
    console.log('Admin devices request from:', req.user.emails[0].value);

    const rows = await fetchGoogleSheet();
    const allDevices = parseSheetData(rows);
    
    // Filter devices based on user's permissions
    const filteredDevices = filterDevicesByPermissions(allDevices, req.userPermissions);
    
    console.log(`Returning ${filteredDevices.length} of ${allDevices.length} devices for user's buildings: ${req.userPermissions.buildings.join(', ')}`);
    res.json(filteredDevices);
  } catch (error) {
    console.error('Error loading devices:', error);
    res.status(500).json({
      error: 'Failed to load devices from Google Sheets',
      details: error.message
    });
  }
});

app.post('/api/admin/devices', requireAuthWithPermissions, async (req, res) => {
  try {
    const newDevice = req.body;
    console.log('Device add requested by:', req.user.emails[0].value, newDevice);

    // Validate user can access the specified building
    if (newDevice.building && !canAccessBuilding(req.userPermissions, newDevice.building)) {
      return res.status(403).json({
        error: 'Access denied',
        message: `You don't have permission to manage devices in building: ${newDevice.building}`
      });
    }

    // Process the device config (convert URLs to IDs if needed)
    const processedDevice = processDeviceConfig(newDevice);

    if (sheets) {
      await addDeviceToSheet(processedDevice);
      console.log(`✅ Device ${processedDevice.deviceId} added to Google Sheets by ${req.user.emails[0].value}`);

      res.json({
        success: true,
        message: `Device "${processedDevice.deviceId}" added successfully to Google Sheets!`,
        device: processedDevice
      });
    } else {
      res.json({
        success: true,
        message: 'Device configuration saved. Please add this device manually to your Google Sheet for now.',
        device: processedDevice,
        requiresManualUpdate: true
      });
    }
  } catch (error) {
    console.error('Error adding device:', error);
    res.status(500).json({
      error: 'Failed to add device',
      details: error.message
    });
  }
});

// Update device editing to include building validation:
app.put('/api/admin/devices/:deviceId', requireAuthWithPermissions, async (req, res) => {
  try {
    const deviceId = req.params.deviceId;
    const updates = req.body;

    console.log(`Device update requested for ${deviceId} by:`, req.user.emails[0].value);

    // Get existing device to check current building
    const rows = await fetchGoogleSheet();
    const allDevices = parseSheetData(rows);
    const existingDevice = allDevices.find(d => d.deviceId === deviceId);
    
    if (!existingDevice) {
      return res.status(404).json({ error: 'Device not found' });
    }

    // Check if user can access the current building
    if (!canAccessBuilding(req.userPermissions, existingDevice.building)) {
      return res.status(403).json({
        error: 'Access denied',
        message: 'You don\'t have permission to modify this device'
      });
    }

    // If changing building, check access to new building too
    if (updates.building && updates.building !== existingDevice.building) {
      if (!canAccessBuilding(req.userPermissions, updates.building)) {
        return res.status(403).json({
          error: 'Access denied',
          message: `You don't have permission to move devices to building: ${updates.building}`
        });
      }
    }

    // Process the updates (convert URLs to IDs if needed)
    const processedUpdates = processDeviceConfig(updates);

    if (sheets) {
      await updateDeviceInSheet(deviceId, processedUpdates);
      console.log(`✅ Device ${deviceId} updated in Google Sheets by ${req.user.emails[0].value}`);

      res.json({
        success: true,
        message: `Device "${deviceId}" updated successfully in Google Sheets!`,
        deviceId: deviceId,
        updates: processedUpdates
      });
    } else {
      res.json({
        success: true,
        message: 'Device configuration updated. Please update this device manually in your Google Sheet for now.',
        deviceId: deviceId,
        updates: processedUpdates,
        requiresManualUpdate: true
      });
    }
  } catch (error) {
    console.error('Error updating device:', error);
    res.status(500).json({
      error: 'Failed to update device',
      details: error.message
    });
  }
});

app.delete('/api/admin/devices/:deviceId', requireAuthWithPermissions, async (req, res) => {
  try {
    const deviceId = req.params.deviceId;
    console.log(`Device delete requested for: ${deviceId} by:`, req.user.emails[0].value);

    // Get existing device to check building permission
    const rows = await fetchGoogleSheet();
    const allDevices = parseSheetData(rows);
    const existingDevice = allDevices.find(d => d.deviceId === deviceId);
    
    if (!existingDevice) {
      return res.status(404).json({ error: 'Device not found' });
    }

    // Check if user can access this device's building
    if (!canAccessBuilding(req.userPermissions, existingDevice.building)) {
      return res.status(403).json({
        error: 'Access denied',
        message: 'You don\'t have permission to delete this device'
      });
    }

    if (sheets) {
      await deleteDeviceFromSheet(deviceId);
      console.log(`✅ Device ${deviceId} deleted from Google Sheets by ${req.user.emails[0].value}`);

      res.json({
        success: true,
        message: `Device "${deviceId}" deleted successfully from Google Sheets!`,
        deviceId: deviceId
      });
    } else {
      res.json({
        success: true,
        message: 'Device marked for deletion. Please remove this device manually from your Google Sheet for now.',
        deviceId: deviceId,
        requiresManualUpdate: true
      });
    }
  } catch (error) {
    console.error('Error deleting device:', error);
    res.status(500).json({
      error: 'Failed to delete device',
      details: error.message
    });
  }
});

// API route to get service account info (district admin only)
app.get('/api/admin/service-info', requireAuthWithPermissions, (req, res) => {
  // This endpoint is highly sensitive and should only be available to district admins.
  if (req.userPermissions.level !== 'district') {
    return res.status(403).json({
      error: 'Access Denied',
      message: 'You do not have permission to view service account information.'
    });
  }

  try {
    // Read the email directly from the service account JSON file.
    //const serviceAccountPath = path.join(__dirname, 'service-account-key.json');
    const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (fs.existsSync(serviceAccountPath)) {
      const serviceAccount = require(serviceAccountPath); // require() caches the file read
      const serviceAccountEmail = serviceAccount.client_email;

      if (serviceAccountEmail) {
        return res.json({ serviceAccountEmail });
      }
    }
    // If we reach here, the file or the email within it was not found.
    throw new Error('service-account-key.json not found or is missing client_email.');

  } catch (error) {
    console.error('Error reading service account info:', error.message);
    res.status(404).json({
      error: 'Not Found',
      message: 'Service account key file is not configured correctly on the server.'
    });
  }
});


// ==================== ALERT API ROUTES ====================

// Get all alerts (admin only)
app.get('/api/admin/alerts', requireAuthWithPermissions, async (req, res) => {
  try {
    console.log('Admin alerts request from:', req.user.emails[0].value);

    const alertRows = await fetchAlertsSheet();
    const allAlerts = parseAllAlertsDataForAdmin(alertRows);
    
    // Filter alerts based on user's permissions
    const filteredAlerts = filterAlertsByPermissions(allAlerts, req.userPermissions);

    console.log(`Returning ${filteredAlerts.length} of ${allAlerts.length} alerts for user's buildings`);
    res.json(filteredAlerts);
  } catch (error) {
    console.error('Error loading alerts:', error);
    res.status(500).json({
      error: 'Failed to load alerts from Google Sheets',
      details: error.message
    });
  }
});

// Add new alert (admin only)
app.post('/api/admin/alerts', requireAuthWithPermissions, async (req, res) => {
  try {
    const newAlert = req.body;
    console.log('Alert add requested by:', req.user.emails[0].value, newAlert);

    // --- Enhanced Validation ---
    if (!newAlert.name || !newAlert.buildings || newAlert.buildings.length === 0) {
      return res.status(400).json({
        error: 'Missing required fields',
        message: 'Alert name and at least one building are required.'
      });
    }

    switch (newAlert.type) {
      case 'slide':
        if (!newAlert.slideId) {
          return res.status(400).json({ error: 'Missing required fields', message: 'Google Slide ID is required for this alert type.' });
        }
        break;
      case 'custom':
        if (!newAlert.title || !newAlert.text) {
          return res.status(400).json({ error: 'Missing required fields', message: 'Title and Message Body are required for a custom alert.' });
        }
        break;
      case 'srp':
        if (!newAlert.srpAction) {
          return res.status(400).json({ error: 'Missing required fields', message: 'A Standard Response Protocol action is required.' });
        }
        break;
      case 'big-game':
        if (!newAlert.hudlUrl) {
          return res.status(400).json({ error: 'Missing required fields', message: 'Hudl Game URL is required for a Big Game alert.' });
        }
        break;
      default:
        return res.status(400).json({ error: 'Invalid alert type', message: `Unknown alert type: ${newAlert.type}` });
    }
    // Validate user can access all specified buildings
    const invalidBuildings = newAlert.buildings.filter(building => 
      !canAccessBuilding(req.userPermissions, building)
    );

    if (invalidBuildings.length > 0) {
      return res.status(403).json({
        error: 'Access denied',
        message: `You don't have permission to create alerts for buildings: ${invalidBuildings.join(', ')}`
      });
    }

    // Validate start/expiration times
    const timeError = validateAlertTimes(newAlert.starts, newAlert.expires);
    if (timeError) {
      return res.status(400).json({ error: 'Invalid times', message: timeError });
    }

    // Process the alert config (convert URLs to IDs if needed)
    const processedAlert = processDeviceConfig(newAlert);

    if (sheets) {
      const timeError = validateAlertTimes(newAlert.starts, newAlert.expires);
      if (timeError) return res.status(400).json({ error: 'Invalid times', message: timeError });

      const alertWithId = await addAlertToSheet(processedAlert);
      console.log(`✅ Alert ${alertWithId.alertId} added to Google Sheets by ${req.user.emails[0].value}`);

      res.json({
        success: true,
        message: `Alert "${processedAlert.name}" added successfully!`,
        alert: alertWithId
      });

      // Push a refresh to affected devices
      const displayRows = await fetchGoogleSheet();
      const devices = parseSheetData(displayRows);
      const targetDeviceIds = devices
          .filter(d => processedAlert.buildings.includes(d.building))
          .map(d => d.deviceId);

      if (targetDeviceIds.length > 0) {
          pushToDevices(targetDeviceIds, { type: 'refresh' });
      }
    } else {
      res.json({
        success: true,
        message: 'Alert configuration saved. Please add this alert manually to your Google Sheet for now.',
        alert: processedAlert,
        requiresManualUpdate: true
      });
    }
  } catch (error) {
    console.error('Error adding alert:', error);
    res.status(500).json({
      error: 'Failed to add alert',
      details: error.message
    });
  }
});

// Update alert (admin only)
app.put('/api/admin/alerts/:alertId', requireAuthWithPermissions, async (req, res) => {
  try {
    const alertId = req.params.alertId;
    const updates = req.body;

    console.log(`Alert update requested for ${alertId} by:`, req.user.emails[0].value);

    // Validate required fields
    if (updates.buildings && updates.buildings.length === 0) {
      return res.status(400).json({
        error: 'Missing required fields',
        message: 'At least one building is required'
      });
    }

    // --- Enhanced Validation for updates ---
    if (updates.type) {
      switch (updates.type) {
        case 'slide':
          if (!updates.slideId) return res.status(400).json({ error: 'Missing required fields', message: 'Google Slide ID is required.' });
          break;
        case 'custom':
          if (!updates.title || !updates.text) return res.status(400).json({ error: 'Missing required fields', message: 'Title and Text are required.' });
          break;
        case 'srp':
          if (!updates.srpAction) return res.status(400).json({ error: 'Missing required fields', message: 'SRP Action is required.' });
          break;
        case 'big-game':
          if (!updates.hudlUrl) return res.status(400).json({ error: 'Missing required fields', message: 'Hudl Game URL is required.' });
          break;
      }
    }
    // Get existing alert to check current buildings
    const alertRows = await fetchAlertsSheet();
    const allAlerts = parseAllAlertsDataForAdmin(alertRows);
    const existingAlert = allAlerts.find(a => a.alertId === alertId);
    
    if (!existingAlert) {
      return res.status(404).json({ error: 'Alert not found' });
    }

    // Check if user can access the current alert's buildings
    const currentBuildings = existingAlert.buildings || [];
    // A district admin can always access. A building admin can access if the alert is global
    // or if it targets one of their buildings.
    const hasAccessToCurrent = req.userPermissions.level === 'district' ||
                               currentBuildings.length === 0 ||
                               currentBuildings.some(building => 
                                 canAccessBuilding(req.userPermissions, building)
                               );

    if (!hasAccessToCurrent) {
      return res.status(403).json({
        error: 'Access denied',
        message: 'You don\'t have permission to modify this alert'
      });
    }

    // If changing buildings, validate user can access all new buildings
    if (updates.buildings) {
      const invalidBuildings = updates.buildings.filter(building => 
        !canAccessBuilding(req.userPermissions, building)
      );

      if (invalidBuildings.length > 0) {
        return res.status(403).json({
          error: 'Access denied',
          message: `You don't have permission to target buildings: ${invalidBuildings.join(', ')}`
        });
      }
    }

    // validate start/expiration times
    const timeError = validateAlertTimes(
      updates.starts !== undefined ? updates.starts : existingAlert.starts,
      updates.expires !== undefined ? updates.expires : existingAlert.expires
    );
    if (timeError) {
      return res.status(400).json({ error: 'Invalid times', message: timeError });
    }


    // Process the updates (convert URLs to IDs if needed)
    const processedUpdates = processDeviceConfig(updates);

    if (sheets) {
      await updateAlertInSheet(alertId, processedUpdates);
      console.log(`✅ Alert ${alertId} updated in Google Sheets by ${req.user.emails[0].value}`);

      res.json({
        success: true,
        message: `Alert "${alertId}" updated successfully!`,
        alertId: alertId,
        updates: processedUpdates
      });

      // Push a refresh to affected devices (both old and new buildings)
      const affectedBuildings = new Set([...(existingAlert.buildings || []), ...(processedUpdates.buildings || [])]);
      const displayRows = await fetchGoogleSheet();
      const devices = parseSheetData(displayRows);
      const targetDeviceIds = devices
          .filter(d => affectedBuildings.has(d.building))
          .map(d => d.deviceId);
      if (targetDeviceIds.length > 0) {
          pushToDevices(targetDeviceIds, { type: 'refresh' });
      }
    } else {
      res.json({
        success: true,
        message: 'Alert configuration updated. Please update this alert manually in your Google Sheet for now.',
        alertId: alertId,
        updates: processedUpdates,
        requiresManualUpdate: true
      });
    }
  } catch (error) {
    console.error('Error updating alert:', error);
    res.status(500).json({
      error: 'Failed to update alert',
      details: error.message
    });
  }
});

// Delete alert (admin only)
app.delete('/api/admin/alerts/:alertId', requireAuthWithPermissions, async (req, res) => {
  try {
    const alertId = req.params.alertId;
    console.log(`Alert delete requested for: ${alertId} by:`, req.user.emails[0].value);

    // Get existing alert to check building permission
    const alertRows = await fetchAlertsSheet();
    const allAlerts = parseAllAlertsDataForAdmin(alertRows);
    const existingAlert = allAlerts.find(a => a.alertId === alertId);
    
    if (!existingAlert) {
      return res.status(404).json({ error: 'Alert not found' });
    }

    // Check if user can access this alert's buildings
    const alertBuildings = existingAlert.buildings || [];
    // A district admin can always access. A building admin can access if the alert is global
    // or if it targets one of their buildings.
    const hasAccess = req.userPermissions.level === 'district' ||
                      alertBuildings.length === 0 ||
                      alertBuildings.some(building => 
                        canAccessBuilding(req.userPermissions, building)
                      );

    if (!hasAccess) {
      return res.status(403).json({
        error: 'Access denied',
        message: 'You don\'t have permission to delete this alert'
      });
    }

    if (sheets) {
      await deleteAlertFromSheet(alertId);
      console.log(`✅ Alert ${alertId} deleted from Google Sheets by ${req.user.emails[0].value}`);

      res.json({
        success: true,
        message: `Alert "${alertId}" deleted successfully from Google Sheets!`,
        alertId: alertId
      });

      // Push a refresh to affected devices
      if (existingAlert.buildings && existingAlert.buildings.length > 0) {
          const displayRows = await fetchGoogleSheet();
          const devices = parseSheetData(displayRows);
          const targetDeviceIds = devices
              .filter(d => existingAlert.buildings.includes(d.building))
              .map(d => d.deviceId);
          if (targetDeviceIds.length > 0) {
              pushToDevices(targetDeviceIds, { type: 'refresh' });
          }
      }
    } else {
      res.json({
        success: true,
        message: 'Alert marked for deletion. Please remove this alert manually from your Google Sheet for now.',
        alertId: alertId,
        requiresManualUpdate: true
      });
    }
  } catch (error) {
    console.error('Error deleting alert:', error);
    res.status(500).json({
      error: 'Failed to delete alert',
      details: error.message
    });
  }
});

// Toggle alert active status (quick action for admin)
app.patch('/api/admin/alerts/:alertId/toggle', requireAuthWithPermissions, async (req, res) => {
  try {
    const alertId = req.params.alertId;

    // Get current alert status
    const alertRows = await fetchAlertsSheet();
    const allAlerts = parseAllAlertsDataForAdmin(alertRows);
    const currentAlert = allAlerts.find(alert => alert.alertId === alertId);

    if (!currentAlert) {
      return res.status(404).json({
        error: 'Alert not found',
        alertId: alertId
      });
    }

    // Toggle the active status
    const newActiveStatus = !currentAlert.active;

    if (sheets) {
      await updateAlertInSheet(alertId, { active: newActiveStatus });
      console.log(`✅ Alert ${alertId} toggled to ${newActiveStatus ? 'active' : 'inactive'}`);

      res.json({
        success: true,
        message: `Alert "${alertId}" ${newActiveStatus ? 'activated' : 'deactivated'}!`,
        alertId: alertId,
        active: newActiveStatus
      });

      // Push a refresh to affected devices
      if (currentAlert.buildings && currentAlert.buildings.length > 0) {
          const displayRows = await fetchGoogleSheet();
          const devices = parseSheetData(displayRows);
          const targetDeviceIds = devices
              .filter(d => currentAlert.buildings.includes(d.building))
              .map(d => d.deviceId);
          if (targetDeviceIds.length > 0) {
              pushToDevices(targetDeviceIds, { type: 'refresh' });
          }
      }
    } else {
      res.json({
        success: true,
        message: 'Alert status toggled. Please update this alert manually in your Google Sheet for now.',
        alertId: alertId,
        active: newActiveStatus,
        requiresManualUpdate: true
      });
    }
  } catch (error) {
    console.error('Error toggling alert:', error);
    res.status(500).json({
      error: 'Failed to toggle alert',
      details: error.message
    });
  }
});

// Deploy alert immediately to all targeted devices
app.post('/api/admin/alerts/:alertId/deploy', requireAuthWithPermissions, async (req, res) => {
  try {
    const alertId = req.params.alertId;
    
    // Get alert details from sheet
    const alertRows = await fetchAlertsSheet();
    const alerts = parseAlertsData(alertRows);
    const alert = alerts.find(a => a.alertId === alertId);
    
    if (!alert) {
      return res.status(404).json({ error: 'Alert not found' });
    }
    
    // Push to devices in targeted buildings
    const buildings = alert.buildings || [];
    let totalPushed = 0;

    // Fetch device data once to avoid multiple API calls in the loop
    const displayRows = await fetchGoogleSheet();
    const devices = parseSheetData(displayRows);
    
    
    for (const building of buildings) {
      // Get devices for this building
      const buildingDevices = devices
        .filter(device => device.building === building)
        .map(device => device.deviceId);
      
      if (buildingDevices.length > 0) {
        const results = pushToDevices(buildingDevices, {
          type: 'alert',
          alertId: alertId,
          slideId: alert.slideId,
          priority: alert.priority
        });
        totalPushed += results.filter(r => r.success).length;
      }
    }
    
    res.json({ 
      success: true, 
      devicesNotified: totalPushed,
      buildings: buildings,
      alertId: alertId
    });
  } catch (error) {
    console.error('Error deploying alert:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==================== END ALERT API ROUTES ====================

// API route to get slide count for a presentation
app.get('/api/slide-info/:slideId', async (req, res) => {
  const { slideId } = req.params;
  if (!slidesApi) {
    return res.status(503).json({ error: 'Google Slides API service is not available.' });
  }

  try {
    console.log(`Fetching slide info for presentation: ${slideId}`);
    const presentation = await slidesApi.presentations.get({
      presentationId: slideId,
      fields: 'slides.slideProperties.isSkipped' // Only request the necessary fields
    });

    if (!presentation.data.slides) {
      return res.json({ slideId, activeSlides: 0, totalSlides: 0 });
    }

    const totalSlides = presentation.data.slides.length;
    // Filter out slides that are marked as "skipped" in the presentation
    const activeSlides = presentation.data.slides.filter(slide => !slide.slideProperties.isSkipped);
    const activeSlideCount = activeSlides.length;

    console.log(`📊 Slide info for ${slideId}: Total ${totalSlides} slides, ${activeSlideCount} active.`);

    res.json({
      slideId: slideId,
      activeSlides: activeSlideCount,
      totalSlides: totalSlides
    });
  } catch (error) {
    console.error(`Error fetching slide info for ${slideId}:`, error.message);
    res.status(404).json({ error: 'Could not retrieve presentation details. Check if the Slide ID is correct and the presentation is shared with the service account.' });
  }
});

/**
 * Fetches a menu from the Nutrislice API and formats it as HTML.
 * @param {string} schoolSlug - The Nutrislice slug for the school (e.g., 'orono-high-school').
 * @param {string} mealType - The type of meal ('breakfast' or 'lunch').
 * @param {object} dateInfo - An object containing year, month, day, and yyyymmdd string.
 * @returns {Promise<string|null>} - A promise that resolves to the HTML string or null if no menu is found.
 */
async function fetchAndFormatNutrisliceMenu(schoolSlug, mealType, dateInfo) {
  const { year, month, day, yyyymmdd } = dateInfo;
  const apiUrl = `https://orono.api.nutrislice.com/menu/api/weeks/school/${schoolSlug}/menu-type/${mealType}/${year}/${month}/${day}/?format=json`;

  try {
      const { data } = await axios.get(apiUrl);

      // Find today's menu data within the 'days' array
      const todayData = data.days.find(d => d.date === yyyymmdd);
      if (!todayData || !todayData.menu_items || todayData.menu_items.length === 0) {
          return null; // No menu items for today
      }

      // Group food items by category
      const itemsByCategory = {};
      todayData.menu_items.forEach(item => {
          if (!item.food || !item.food.name) return;
          const category = item.menu_category ? item.menu_category.name : 'Uncategorized';
          
          if (!itemsByCategory[category]) {
              itemsByCategory[category] = [];
          }
          itemsByCategory[category].push(item.food.name);
      });

      if (Object.keys(itemsByCategory).length === 0) return null;

      // Build HTML from the grouped items
      let html = '';
      for (const category in itemsByCategory) {
        html += `<div class="menu-category">`;
        // Only show the category heading if it's not "Uncategorized"
        if (category.toLowerCase() !== 'uncategorized') {
            html += `<h4>${category}</h4>`;
        }
        html += `<ul>`;
          itemsByCategory[category].forEach(foodName => {
              html += `<li>${foodName}</li>`;
          });
          html += `</ul></div>`;
      }
      
      return html;
  } catch (error) {
      if (error.response && error.response.status === 404) {
          console.log(`No ${mealType} menu found via API for ${schoolSlug} on ${yyyymmdd}.`);
      } else {
          console.error(`Error fetching Nutrislice API for ${mealType} (${apiUrl}):`, error.message);
      }
      return null; // Return null on any error to prevent breaking the display
  }
}

// --- New: Building-aware menu API endpoint ---
app.get('/api/menu', async (req, res) => {
  const { building, testDate } = req.query;

  if (!building) return res.status(400).send('Building parameter is required.');

  // Handle the special case where the District Office (DO) uses the
  // Intermediate School (IS) menu, as it has no kitchen of its own.
  let effectiveBuilding = building;
  if (building === 'DO') {
    console.log(`Menu request for District Office (DO), redirecting to Intermediate School (IS) menu.`);
    effectiveBuilding = 'IS';
  } else if (building === 'AC') {
    console.log(`Menu request for Activity Center (AC), redirecting to High School (HS) menu.`);
    effectiveBuilding = 'HS';
  }

  const schoolSlug = SCHOOL_SLUG_MAP[effectiveBuilding];
  // The error message should refer to the *original* building code for clarity.
  if (!schoolSlug) return res.status(404).send(`No menu configuration found for building: ${building}`);

try {
  let today;
  // Allow overriding the date for testing purposes with a 'testDate=YYYY-MM-DD' query param.
  if (testDate && /^\d{4}-\d{2}-\d{2}$/.test(testDate)) {
    console.log(`Using test date for menu lookup: ${testDate}`);
    // Split the date string to avoid timezone issues with the Date constructor.
    // new Date('YYYY-MM-DD') can be off by a day depending on the server's timezone.
    const parts = testDate.split('-').map(part => parseInt(part, 10));
    // new Date(year, monthIndex, day) is safer.
    today = new Date(parts[0], parts[1] - 1, parts[2]);
  } else {
    today = new Date();
  }

  const dateInfo = {
      year: today.getFullYear(),
      month: String(today.getMonth() + 1), // API uses 1-12 for month
      day: String(today.getDate()),
      yyyymmdd: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  };

  console.log(`Fetching menus for building ${building} (${schoolSlug}) on ${dateInfo.yyyymmdd}`);
  const [breakfastHtml, lunchHtml] = await Promise.all([
      fetchAndFormatNutrisliceMenu(schoolSlug, 'breakfast', dateInfo),
      fetchAndFormatNutrisliceMenu(schoolSlug, 'lunch', dateInfo)
  ]);

  let combinedHtml = '';
  if (breakfastHtml) combinedHtml += `<div class="menu-section"><h2 class="menu-section-title">Breakfast</h2>${breakfastHtml}</div>`;
  if (lunchHtml) combinedHtml += `<div class="menu-section"><h2 class="menu-section-title">Lunch</h2>${lunchHtml}</div>`;

  if (combinedHtml) {
    res.setHeader('Content-Type', 'text/html');
    res.send(combinedHtml);
  } else {
    const fullDateString = today.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    res.status(404).send(`<div class="module-error"><h2>No menus available for ${fullDateString}.</h2></div>`);
  }
} catch (error) {
  console.error(`Error during menu fetch for building ${building}:`, error.message);
  res.status(500).send(`<div class="module-error"><h2>Error</h2><p>Could not load menu.</p></div>`);
}
});

// --- New: Weather API Endpoint ---
app.get('/api/weather', async (req, res) => {
  const { coords } = req.query;
  if (!coords) {
    return res.status(400).json({ error: 'Coordinates are required.' });
  }

  const [lat, lon] = coords.split(',');
  if (!lat || !lon) {
    return res.status(400).json({ error: 'Invalid coordinates format. Use "lat,lon".' });
  }

  try {
    // NWS API requires a User-Agent header.
    const apiHeaders = { 'User-Agent': 'OPSsign2/1.0 (orono.k12.mn.us)' };

    // Step 1: Get the gridpoint URL from weather.gov
    const pointsUrl = `https://api.weather.gov/points/${lat},${lon}`;
    const pointsResponse = await axios.get(pointsUrl, { headers: apiHeaders });
    const forecastUrl = pointsResponse.data.properties.forecastHourly;

    if (!forecastUrl) throw new Error('Could not retrieve forecast URL from weather.gov');

    // Step 2: Get the hourly forecast from the gridpoint URL
    const forecastResponse = await axios.get(forecastUrl, { headers: apiHeaders });
    const currentForecast = forecastResponse.data.properties.periods[0];

    if (!currentForecast) throw new Error('No current forecast data available.');

    const weatherData = {
      temperature: currentForecast.temperature,
      unit: currentForecast.temperatureUnit,
      description: currentForecast.shortForecast,
      icon: currentForecast.icon // This is a URL to a weather icon
    };
    res.json(weatherData);
  } catch (error) {
    console.error(`Weather API error for coords ${coords}:`, error.message);
    res.status(500).json({ error: 'Failed to retrieve weather data.' });
  }
});

// Simple test route
app.get('/simple-test', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
        <title>Simple Test</title>
        <style>
            body { font-family: Arial; margin: 40px; }
            .test { background: lightblue; padding: 20px; }
        </style>
    </head>
    <body>
        <div class="test">
            <h1>Simple Test Page</h1>
            <p>If you can see this, the server is working!</p>
            <div id="output">Testing JavaScript...</div>
        </div>
        <script>
            console.log('JavaScript is working!');
            document.getElementById('output').innerHTML = 'JavaScript is working!';
        </script>
    </body>
    </html>
  `);
});

// Test route for debugging
app.get('/test', (req, res) => {
  res.send(`
    <html>
      <body>
        <h1>OPSsign2 Server Test</h1>
        <p>Server is running successfully!</p>
        <p>Time: ${new Date().toISOString()}</p>
        <p>Environment: ${process.env.NODE_ENV || 'development'}</p>
        <p><a href="/api/health">Health Check</a></p>
        <p><a href="/api/device-config/test-device">Test Device Config</a></p>
        <p><a href="/?deviceId=test-device">Digital Display</a></p>
        <p><a href="/admin">Admin Interface</a></p>
        <p><a href="/api/admin/sse/status">SSE Status</a></p>
      </body>
    </html>
  `);
});

// Simple test route to verify auth middleware
app.get('/test-auth', (req, res) => {
  if (req.isAuthenticated()) {
    res.send(`<h1>You are logged in as: ${req.user.emails[0].value}</h1><a href="/auth/logout">Logout</a>`);
  } else {
    res.send(`<h1>You are NOT logged in</h1><a href="/auth/google">Login with Google</a>`);
  }
});

// --- NEW: Intelligent HLS Stream Proxy with Playlist Rewriting ---
app.get('/api/stream-proxy', async (req, res) => {
    const targetUrl = req.query.url;

    if (!targetUrl) {
        return res.status(400).send('Proxy Error: Missing "url" query parameter.');
    }
    console.log(`[PROXY] Request for: ${targetUrl}`);

    try {
        const response = await axios({
            method: 'get',
            url: targetUrl,
            // Fetch playlists as text, but stream video segments
            responseType: targetUrl.endsWith('.m3u8') ? 'text' : 'stream'
        });

        // If it's a playlist, we need to rewrite the URLs inside it.
        if (targetUrl.endsWith('.m3u8')) {
            const baseUrl = new URL(targetUrl);
            const rewrittenPlaylist = response.data.split('\n').map(line => {
                // If a line is not a comment and not empty, it's a URL to a segment or another playlist.
                if (line && !line.startsWith('#')) {
                    // Construct the full URL for the segment.
                    const segmentUrl = new URL(line, baseUrl).href;
                    // Return the proxied URL for the segment.
                    return `/api/stream-proxy?url=${encodeURIComponent(segmentUrl)}`;
                }
                return line;
            }).join('\n');

            res.set('Content-Type', 'application/vnd.apple.mpegurl');
            res.send(rewrittenPlaylist);
        } else {
            // For all other files (like .ts video segments), just pipe them directly.
            // --- FIX: Pass through the original Content-Type header ---
            // This tells the browser it's receiving a video segment.
            res.set('Content-Type', response.headers['content-type']);
            response.data.pipe(res);
        }
    } catch (error) {
        console.error(`[PROXY] Error for ${targetUrl}:`, error.message);
        res.status(502).send(`Proxy Error: Failed to fetch the requested resource.`);
    }
});

// --- Use the robust FFmpeg HLS Proxy ---
app.use('/api/hls-proxy', hlsProxyRouter);

// Car Rider Pro Token Registration Route
app.use('/api/crp', crpTokenRouter); 

// Hudl Focus camera HLS stream (produced by hudl-hls.service -> /var/www/hudl tmpfs)
app.use('/hudl', express.static('/var/www/hudl', {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.m3u8')) {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    sseConnections: connectedDevices.size,
    connectedDevices: getConnectedDevices()
  });
});

// Serve static files AFTER all routes to prevent conflicts
app.use(express.static(path.join(__dirname, 'public')));
app.use('/themes', express.static('themes'));
app.use('/templates', express.static('templates'));

// Protect admin directory but allow static files after authentication
app.use('/admin', (req, res, next) => {
  // If requesting the main admin page, require auth and handle specially
  if (req.path === '/' || req.path === '') {
    return requireAuthWithPermissions(req, res, next);
  }

  // For static files (CSS, JS, etc.), check auth but serve files
  if (req.isAuthenticated()) {
    express.static('admin')(req, res, next);
  } else {
    res.status(401).send('Authentication required');
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Server error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(port, '0.0.0.0', async () => {
  console.log(`🚀 OPSsign2 server running on port ${port}`);
  console.log(`📱 Digital signage: http://sign.orono.k12.mn.us:${port}`);
  console.log(`⚙️  Admin interface: http://sign.orono.k12.mn.us:${port}/admin`);
  console.log(`🏠 Homepage: http://sign.orono.k12.mn.us:${port}`);
  console.log(`🔐 Login URL: http://sign.orono.k12.mn.us:${port}/auth/google`);
  console.log(`📡 SSE endpoint: http://sign.orono.k12.mn.us:${port}/api/device/{deviceId}/events`);

  
  // Initialize Google APIs
  await initializeGoogleApis();

  // Initialize ping monitoring
  console.log(`🏓 Starting ping monitoring...`);
  await updateDeviceIPs();
  await pingAllDevices();

  // Check devices every 2 minutes
  setInterval(async () => {
    await updateDeviceIPs(); // Refresh IP list from Google Sheets
    await pingAllDevices();  // Ping all devices
  }, 120000); // 2 minutes

});

module.exports = app;
