# Live Location — OpenStreetMap Prototype

A beginner-friendly web application for consent-based location sharing.

## Technology

- HTML, CSS and JavaScript
- Leaflet.js for the interactive map
- OpenStreetMap for map tiles
- Browser Geolocation API for GPS coordinates
- Supabase PostgreSQL and RPC functions for sharing location data

## Project structure

```text
trackmybus-location-sharing/
|
|-- index.html
|-- README.md
|-- supabase.sql
|
|-- css/
|   |-- styles.css
|
|-- js/
    |-- app.js
    |-- config.js
```

## Step 1 — Create a Supabase project

1. Visit https://supabase.com and create a project.
2. Open the SQL Editor in your project dashboard.
3. Open `supabase.sql` from this project.
4. Copy the entire SQL script into the SQL Editor.
5. Run the script and check that it completes successfully.

## Step 2 — Configure the website

1. In Supabase, open Project Settings -> API.
2. Copy the Project URL.
3. Copy the anon/public key.
4. Copy `js/config.example.js` to `js/config.js` (if `js/config.js` does not already exist) and open `js/config.js`.
5. Replace the two placeholder strings with your Project URL and anon/public key.

`js/config.js` is listed in `.gitignore` so your project credentials stay local.
Never use the `service_role` key in frontend JavaScript.

## Step 3 — Run on your computer

GPS is supported on secure origins:
- `http://localhost` is allowed for local development.
- A deployed website must use HTTPS.

One simple local option:
1. Open this folder in VS Code.
2. Install the Live Server extension if you do not already have it.
3. Right-click `index.html`.
4. Choose "Open with Live Server".

## Step 4 — Test on two devices

1. Deploy the site using the instructions below, or use localhost for a single-device UI test.
2. Open the HTTPS website on the phone that will share location.
3. Choose "Share my location".
4. Press "Start sharing" and grant location permission.
5. Send the generated code privately to the viewer.
6. On the second device, open the same website.
7. Choose "View location", enter the code and connect.
8. The map should update as new GPS coordinates arrive.
9. Press "Stop sharing" on the sender device when finished.

For two physical devices, use the deployed HTTPS URL. A localhost URL on one device is not the same server as localhost on another device.

## Step 5 — Deploy with Netlify

1. Visit https://app.netlify.com/drop.
2. Sign in or create a free account.
3. Drag the complete project folder (the folder containing `index.html`) into the drop area.
4. Netlify will publish the website and provide an HTTPS URL.
5. Open that URL on both devices and test the sharing flow.

If you edit the files later, upload the updated folder again or connect a Git repository for continuous deployment.

## How it works

### Sender
The sender presses Start sharing. JavaScript calls `navigator.geolocation.watchPosition()`.
The browser returns latitude and longitude. The application sends them to Supabase using the
`update_shared_location` database function.

### Viewer
The viewer enters the sharing code. The application calls `get_shared_location` and then checks
for a newer location every three seconds. Leaflet moves the map marker to the latest coordinates.

### Why is there a sender secret?
The sender browser creates a random secret. Only its SHA-256 hash is stored in the database.
The secret is required to update or stop that session. The viewer only needs the sharing code.

## Important limitations and privacy

- The sender must knowingly start sharing and can stop it at any time.
- The sender page must remain open. Mobile browsers can pause GPS when the tab is backgrounded or the screen is locked.
- Browser GPS usually requires HTTPS, except on localhost.
- Anyone with the active sharing code can view the location. Share the code privately.
- This prototype does not include user accounts, production abuse prevention, or server-side rate limiting. Do not use it to track someone without their knowledge and permission.
- Old sessions are hidden from viewers after 24 hours. Configure a scheduled cleanup if you want old database rows deleted.
- Use OpenStreetMap tiles responsibly and follow the tile usage policy: https://operations.osmfoundation.org/policies/tiles/

## TrackMyBus learning connection

This prototype demonstrates the core flow:

GPS device -> coordinates -> backend -> second device -> map marker

For TrackMyBus, the sender can later become the driver app, the viewer can become the student app,
and a session can represent an active bus trip. A production TrackMyBus system will also need
authentication, driver/admin roles, bus and route records, stronger authorization and monitoring.
