/**
 * lambda-handler.js — SkyRoute API for LocalStack Lambda
 *
 * Ports the full mock-flight-server.js to a standalone ESM Lambda handler.
 * No external dependencies — pure Node.js.
 * Returns CORS headers on every response so the S3-hosted UI can call it.
 */

// ─── CORS ─────────────────────────────────────────────────────────────────────

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
  'Access-Control-Max-Age':       '86400',
};

function respond(statusCode, body, extra = {}) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', ...CORS, ...extra },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

// ─── Airport data ─────────────────────────────────────────────────────────────

const AIRPORTS = {
  JFK:{city:"New York",    country:"US",utc:-5},  LHR:{city:"London",      country:"GB",utc:0},
  NRT:{city:"Tokyo",       country:"JP",utc:9},   SYD:{city:"Sydney",      country:"AU",utc:11},
  DXB:{city:"Dubai",       country:"AE",utc:4},   SIN:{city:"Singapore",   country:"SG",utc:8},
  CDG:{city:"Paris",       country:"FR",utc:1},   LAX:{city:"Los Angeles", country:"US",utc:-8},
  FRA:{city:"Frankfurt",   country:"DE",utc:1},   HKG:{city:"Hong Kong",   country:"HK",utc:8},
  BOM:{city:"Mumbai",      country:"IN",utc:5.5}, DFW:{city:"Dallas",      country:"US",utc:-6},
  DOH:{city:"Doha",        country:"QA",utc:3},   IST:{city:"Istanbul",    country:"TR",utc:3},
  AMS:{city:"Amsterdam",   country:"NL",utc:1},   ORD:{city:"Chicago",     country:"US",utc:-6},
  ICN:{city:"Seoul",       country:"KR",utc:9},   BKK:{city:"Bangkok",     country:"TH",utc:7},
  DEL:{city:"Delhi",       country:"IN",utc:5.5}, MIA:{city:"Miami",       country:"US",utc:-5},
  SFO:{city:"San Francisco",country:"US",utc:-8}, YYZ:{city:"Toronto",     country:"CA",utc:-5},
  GRU:{city:"São Paulo",   country:"BR",utc:-3},  CPT:{city:"Cape Town",   country:"ZA",utc:2},
  MCT:{city:"Muscat",      country:"OM",utc:4},   AUH:{city:"Abu Dhabi",   country:"AE",utc:4},
  KUL:{city:"Kuala Lumpur",country:"MY",utc:8},   CGK:{city:"Jakarta",     country:"ID",utc:7},
  BNE:{city:"Brisbane",    country:"AU",utc:10},  BOS:{city:"Boston",      country:"US",utc:-5},
  ATL:{city:"Atlanta",     country:"US",utc:-5},  DEN:{city:"Denver",      country:"US",utc:-7},
  PHX:{city:"Phoenix",     country:"US",utc:-7},  SLC:{city:"Salt Lake City",country:"US",utc:-7},
  LAS:{city:"Las Vegas",   country:"US",utc:-8},  DUB:{city:"Dublin",      country:"IE",utc:0},
  MAD:{city:"Madrid",      country:"ES",utc:1},   HEL:{city:"Helsinki",    country:"FI",utc:2},
  CPH:{city:"Copenhagen",  country:"DK",utc:1},   LIS:{city:"Lisbon",      country:"PT",utc:0},
  KEF:{city:"Reykjavik",   country:"IS",utc:0},   BAH:{city:"Bahrain",     country:"BH",utc:3},
  AMM:{city:"Amman",       country:"JO",utc:3},   CMB:{city:"Colombo",     country:"LK",utc:5.5},
  AMD:{city:"Ahmedabad",   country:"IN",utc:5.5}, GOI:{city:"Goa",         country:"IN",utc:5.5},
  COK:{city:"Kochi",       country:"IN",utc:5.5}, CAN:{city:"Guangzhou",   country:"CN",utc:8},
  HNL:{city:"Honolulu",    country:"US",utc:-10}, AKL:{city:"Auckland",    country:"NZ",utc:12},
  NAN:{city:"Nadi",        country:"FJ",utc:12},
  ZRH:{city:"Zurich",      country:"CH",utc:1},
};

// ─── Route templates ──────────────────────────────────────────────────────────

const ROUTES = {
  "JFK-LHR":[
    {airline:"British Airways",  fn:"BA178", stops:0,         dur:425,price:489,ot:91,dep:"22:10"},
    {airline:"Virgin Atlantic",  fn:"VS4",   stops:0,         dur:435,price:510,ot:87,dep:"09:00"},
    {airline:"American Airlines",fn:"AA100", stops:0,         dur:420,price:478,ot:83,dep:"17:50"},
    {airline:"Delta",            fn:"DL1",   stops:0,         dur:430,price:455,ot:85,dep:"18:15"},
    {airline:"United",           fn:"UA16",  stops:0,         dur:428,price:465,ot:80,dep:"21:00"},
    {airline:"Air France",       fn:"AF006", stops:1,via:"CDG",dur:640,price:468,ot:82,dep:"18:30"},
    {airline:"Lufthansa",        fn:"LH402", stops:1,via:"FRA",dur:660,price:502,ot:86,dep:"18:25"},
    {airline:"KLM",              fn:"KL642", stops:1,via:"AMS",dur:650,price:476,ot:83,dep:"18:45"},
    {airline:"Aer Lingus",       fn:"EI105", stops:1,via:"DUB",dur:600,price:398,ot:84,dep:"21:15"},
    {airline:"Emirates",         fn:"EK201", stops:1,via:"DXB",dur:840,price:1140,ot:93,dep:"23:15"},
    {airline:"Qatar Airways",    fn:"QR703", stops:1,via:"DOH",dur:720,price:560,ot:91,dep:"22:00"},
    {airline:"Turkish Airlines", fn:"TK1",   stops:1,via:"IST",dur:700,price:490,ot:80,dep:"17:00"},
    {airline:"Swiss",            fn:"LX14",  stops:1,via:"ZRH",dur:670,price:520,ot:88,dep:"17:30"},
    {airline:"Iberia",           fn:"IB6253",stops:1,via:"MAD",dur:620,price:441,ot:79,dep:"22:00"},
    {airline:"Finnair",          fn:"AY5",   stops:2,via1:"HEL",via2:"CPH",dur:780,price:404,ot:79,dep:"22:35"},
    {airline:"SAS",              fn:"SK905", stops:1,via:"CPH",dur:680,price:448,ot:79,dep:"22:05"},
    {airline:"Norwegian",        fn:"DY7002",stops:2,via1:"BOS",via2:"KEF",dur:760,price:312,ot:73,dep:"20:30"},
    {airline:"TAP Air Portugal", fn:"TP201", stops:2,via1:"LIS",via2:"MAD",dur:840,price:338,ot:74,dep:"22:00"},
    {airline:"Condor",           fn:"DE901", stops:2,via1:"BOS",via2:"DUB",dur:960,price:289,ot:70,dep:"21:00"},
    {airline:"Icelandair",       fn:"FI614", stops:2,via1:"KEF",via2:"AMS",dur:810,price:395,ot:75,dep:"17:30"},
  ],
  "DFW-LHR":[
    {airline:"American Airlines",fn:"AA50",  stops:0,         dur:570,price:680,ot:85,dep:"18:30"},
    {airline:"British Airways",  fn:"BA192", stops:0,         dur:580,price:720,ot:88,dep:"19:15"},
    {airline:"Virgin Atlantic",  fn:"VS28",  stops:0,         dur:575,price:695,ot:82,dep:"20:00"},
    {airline:"Delta via ATL",    fn:"DL400", stops:1,via:"ATL",dur:760,price:658,ot:81,dep:"08:00"},
    {airline:"United via ORD",   fn:"UA122", stops:1,via:"ORD",dur:780,price:672,ot:78,dep:"07:30"},
    {airline:"Air France",       fn:"AF7",   stops:1,via:"CDG",dur:780,price:710,ot:82,dep:"17:35"},
    {airline:"Lufthansa",        fn:"LH438", stops:1,via:"FRA",dur:790,price:698,ot:84,dep:"17:25"},
    {airline:"KLM",              fn:"KL678", stops:1,via:"AMS",dur:770,price:682,ot:80,dep:"18:00"},
    {airline:"Emirates",         fn:"EK236", stops:1,via:"DXB",dur:900,price:960,ot:91,dep:"22:05"},
    {airline:"Qatar Airways",    fn:"QR743", stops:1,via:"DOH",dur:840,price:748,ot:89,dep:"21:00"},
    {airline:"Turkish Airlines", fn:"TK34",  stops:1,via:"IST",dur:850,price:620,ot:77,dep:"17:30"},
    {airline:"Swiss",            fn:"LX22",  stops:1,via:"ZRH",dur:810,price:724,ot:86,dep:"17:10"},
    {airline:"SAS",              fn:"SK937", stops:2,via1:"ORD",via2:"CPH",dur:900,price:598,ot:76,dep:"07:30"},
    {airline:"Finnair",          fn:"AY55",  stops:1,via:"HEL",dur:840,price:612,ot:80,dep:"16:00"},
    {airline:"Aer Lingus",       fn:"EI112", stops:2,via1:"BOS",via2:"DUB",dur:900,price:560,ot:78,dep:"07:00"},
    {airline:"Norwegian",        fn:"DY7004",stops:2,via1:"JFK",via2:"KEF",dur:1020,price:489,ot:70,dep:"06:00"},
    {airline:"TAP+BA",           fn:"TP210", stops:2,via1:"LIS",via2:"MAD",dur:960,price:540,ot:72,dep:"09:00"},
    {airline:"Iberia",           fn:"IB6101",stops:2,via1:"MAD",via2:"CDG",dur:960,price:590,ot:75,dep:"08:00"},
    {airline:"Delta+AF",         fn:"DL20",  stops:2,via1:"ATL",via2:"CDG",dur:1020,price:635,ot:73,dep:"06:00"},
    {airline:"AA+Iberia",        fn:"AA92",  stops:2,via1:"ORD",via2:"DUB",dur:960,price:590,ot:75,dep:"09:00"},
  ],
  "LHR-DXB":[
    {airline:"Emirates",         fn:"EK7",   stops:0,dur:415,price:295,ot:94,dep:"08:30"},
    {airline:"Emirates",         fn:"EK9",   stops:0,dur:420,price:310,ot:93,dep:"14:00"},
    {airline:"Emirates",         fn:"EK11",  stops:0,dur:425,price:328,ot:91,dep:"21:00"},
    {airline:"British Airways",  fn:"BA107", stops:0,dur:430,price:310,ot:87,dep:"09:00"},
    {airline:"British Airways",  fn:"BA109", stops:0,dur:435,price:335,ot:85,dep:"15:30"},
    {airline:"Virgin Atlantic",  fn:"VS401", stops:0,dur:432,price:298,ot:83,dep:"19:55"},
    {airline:"flydubai",         fn:"FZ1",   stops:0,dur:450,price:215,ot:78,dep:"10:00"},
    {airline:"Qatar Airways",    fn:"QR7",   stops:1,via:"DOH",dur:600,price:278,ot:89,dep:"21:00"},
    {airline:"Etihad",           fn:"EY11",  stops:1,via:"AUH",dur:620,price:265,ot:86,dep:"20:30"},
    {airline:"Lufthansa",        fn:"LH600", stops:1,via:"FRA",dur:700,price:345,ot:84,dep:"08:00"},
    {airline:"Swiss",            fn:"LX18",  stops:1,via:"ZRH",dur:720,price:358,ot:87,dep:"07:10"},
    {airline:"Turkish Airlines", fn:"TK1977",stops:1,via:"IST",dur:780,price:298,ot:79,dep:"07:30"},
    {airline:"KLM",              fn:"KL401", stops:1,via:"AMS",dur:720,price:315,ot:81,dep:"07:55"},
    {airline:"Air France",       fn:"AF642", stops:1,via:"CDG",dur:740,price:325,ot:82,dep:"07:00"},
    {airline:"Oman Air",         fn:"WY101", stops:1,via:"MCT",dur:780,price:240,ot:77,dep:"20:00"},
    {airline:"Gulf Air",         fn:"GF001", stops:2,via1:"BAH",via2:"DOH",dur:860,price:232,ot:73,dep:"21:00"},
    {airline:"Royal Jordanian",  fn:"RJ111", stops:2,via1:"AMM",via2:"DOH",dur:880,price:218,ot:72,dep:"22:00"},
    {airline:"SriLankan",        fn:"UL501", stops:2,via1:"CMB",via2:"BOM",dur:980,price:205,ot:70,dep:"21:30"},
    {airline:"Air Arabia",       fn:"G9401", stops:0,dur:440,price:158,ot:76,dep:"16:00"},
    {airline:"Wizz Air AD",      fn:"5W101", stops:2,via1:"AUH",via2:"MCT",dur:870,price:145,ot:69,dep:"18:00"},
  ],
  "LAX-JFK":[
    {airline:"Delta",            fn:"DL2",   stops:0,dur:330,price:189,ot:86,dep:"07:00"},
    {airline:"Delta",            fn:"DL4",   stops:0,dur:325,price:210,ot:84,dep:"09:30"},
    {airline:"American Airlines",fn:"AA2",   stops:0,dur:330,price:198,ot:81,dep:"06:00"},
    {airline:"American via PHX", fn:"AA4",   stops:1,via:"PHX",dur:430,price:182,ot:77,dep:"12:00"},
    {airline:"United",           fn:"UA6",   stops:0,dur:340,price:175,ot:78,dep:"08:00"},
    {airline:"United via DEN",   fn:"UA8",   stops:1,via:"DEN",dur:455,price:172,ot:75,dep:"17:00"},
    {airline:"JetBlue",          fn:"B6102", stops:0,dur:340,price:149,ot:82,dep:"06:30"},
    {airline:"JetBlue via BOS",  fn:"B6104", stops:1,via:"BOS",dur:505,price:154,ot:80,dep:"14:55"},
    {airline:"Southwest",        fn:"WN1",   stops:0,dur:345,price:119,ot:77,dep:"09:00"},
    {airline:"Southwest",        fn:"WN3",   stops:0,dur:340,price:134,ot:75,dep:"12:30"},
    {airline:"Alaska Airlines",  fn:"AS10",  stops:0,dur:335,price:159,ot:85,dep:"07:30"},
    {airline:"Spirit via LAS",   fn:"NK1",   stops:1,via:"LAS",dur:520,price:74, ot:67,dep:"06:00"},
    {airline:"Frontier 2-stop",  fn:"F9101", stops:2,via1:"DEN",via2:"ORD",dur:690,price:82, ot:66,dep:"07:45"},
    {airline:"Delta via SLC",    fn:"DL202", stops:1,via:"SLC",dur:480,price:245,ot:80,dep:"06:00"},
    {airline:"American via DFW", fn:"AA202", stops:1,via:"DFW",dur:480,price:188,ot:77,dep:"06:00"},
    {airline:"United via ORD",   fn:"UA202", stops:1,via:"ORD",dur:500,price:165,ot:74,dep:"07:00"},
    {airline:"Southwest via LAS",fn:"WN202", stops:1,via:"LAS",dur:540,price:98, ot:72,dep:"06:00"},
    {airline:"JetBlue via BOS",  fn:"B6202", stops:1,via:"BOS",dur:510,price:189,ot:79,dep:"07:00"},
    {airline:"Spirit 2-stop",    fn:"NK202", stops:2,via1:"LAS",via2:"DFW",dur:720,price:65, ot:65,dep:"06:00"},
    {airline:"Frontier 2-stop",  fn:"F9202", stops:2,via1:"PHX",via2:"ATL",dur:720,price:72, ot:66,dep:"07:00"},
  ],
  "DXB-BOM":[
    {airline:"Emirates",         fn:"EK500", stops:0,dur:185,price:165,ot:94,dep:"02:30"},
    {airline:"Emirates",         fn:"EK502", stops:0,dur:190,price:178,ot:93,dep:"09:00"},
    {airline:"Emirates",         fn:"EK504", stops:0,dur:195,price:192,ot:92,dep:"14:30"},
    {airline:"Air India",        fn:"AI925", stops:1,via:"DEL",dur:360,price:126,ot:76,dep:"10:00"},
    {airline:"Air India",        fn:"AI927", stops:1,via:"AMD",dur:345,price:118,ot:75,dep:"17:00"},
    {airline:"IndiGo",           fn:"6E1401",stops:0,dur:200,price:128,ot:82,dep:"20:00"},
    {airline:"IndiGo",           fn:"6E1403",stops:0,dur:195,price:115,ot:81,dep:"06:00"},
    {airline:"SpiceJet via GOI", fn:"SG11",  stops:1,via:"GOI",dur:330,price:96, ot:73,dep:"23:55"},
    {airline:"Vistara",          fn:"UK201", stops:0,dur:195,price:145,ot:84,dep:"11:30"},
    {airline:"Vistara",          fn:"UK203", stops:0,dur:190,price:158,ot:85,dep:"16:00"},
    {airline:"flydubai",         fn:"FZ401", stops:0,dur:210,price:110,ot:79,dep:"07:30"},
    {airline:"Air Arabia",       fn:"G9501", stops:0,dur:215,price:92, ot:77,dep:"18:30"},
    {airline:"Jazeera 2-stop",   fn:"J9401", stops:2,via1:"AUH",via2:"DEL",dur:520,price:76, ot:70,dep:"14:00"},
    {airline:"SalamAir via MCT", fn:"OV201", stops:1,via:"MCT",dur:450,price:78,ot:70,dep:"10:00"},
    {airline:"Qatar via DOH",    fn:"QR501", stops:1,via:"DOH",dur:450,price:258,ot:88,dep:"06:00"},
    {airline:"Etihad via AUH",   fn:"EY201", stops:1,via:"AUH",dur:420,price:225,ot:86,dep:"07:00"},
    {airline:"Air India Express",fn:"IX501", stops:1,via:"COK",dur:340,price:101,ot:74,dep:"19:00"},
    {airline:"GoFirst 2-stop",   fn:"G8501", stops:2,via1:"GOI",via2:"DEL",dur:540,price:88, ot:69,dep:"04:00"},
    {airline:"Oman via MCT",     fn:"WY201", stops:1,via:"MCT",dur:360,price:120,ot:74,dep:"08:00"},
    {airline:"Emirates Business",fn:"EK506", stops:0,dur:195,price:298,ot:93,dep:"21:00"},
  ],
  "SIN-SYD":[
    {airline:"Singapore Air",    fn:"SQ211", stops:0,dur:490,price:445,ot:93,dep:"08:00"},
    {airline:"Singapore Air",    fn:"SQ217", stops:0,dur:495,price:475,ot:91,dep:"19:15"},
    {airline:"Qantas",           fn:"QF2",   stops:0,dur:500,price:468,ot:89,dep:"07:30"},
    {airline:"Qantas",           fn:"QF6",   stops:0,dur:505,price:495,ot:87,dep:"21:30"},
    {airline:"Scoot",            fn:"TR12",  stops:0,dur:510,price:215,ot:81,dep:"06:00"},
    {airline:"Scoot",            fn:"TR14",  stops:0,dur:515,price:188,ot:78,dep:"23:30"},
    {airline:"Jetstar",          fn:"JQ7",   stops:0,dur:520,price:172,ot:76,dep:"18:00"},
    {airline:"AirAsia X",        fn:"D7234", stops:0,dur:525,price:152,ot:74,dep:"07:00"},
    {airline:"Emirates via DXB", fn:"EK401", stops:1,via:"DXB",dur:780,price:682,ot:92,dep:"23:55"},
    {airline:"Cathay via HKG",   fn:"CX101", stops:1,via:"HKG",dur:720,price:552,ot:88,dep:"08:30"},
    {airline:"Malaysia via KUL", fn:"MH125", stops:1,via:"KUL",dur:720,price:418,ot:84,dep:"10:00"},
    {airline:"Thai via BKK",     fn:"TG465", stops:1,via:"BKK",dur:750,price:452,ot:80,dep:"08:00"},
    {airline:"ANA via NRT",      fn:"NH101", stops:1,via:"NRT",dur:780,price:522,ot:86,dep:"00:05"},
    {airline:"Korean via ICN",   fn:"KE101", stops:1,via:"ICN",dur:760,price:498,ot:85,dep:"00:35"},
    {airline:"Virgin Australia", fn:"VA41",  stops:1,via:"BNE",dur:680,price:368,ot:82,dep:"17:40"},
    {airline:"Batik via CGK",    fn:"ID7801",stops:1,via:"CGK",dur:720,price:238,ot:73,dep:"07:00"},
    {airline:"China South",      fn:"CZ368", stops:1,via:"CAN",dur:800,price:322,ot:77,dep:"07:00"},
    {airline:"Japan Air via NRT",fn:"JL775", stops:1,via:"NRT",dur:780,price:538,ot:87,dep:"23:30"},
    {airline:"Scoot+Tiger",      fn:"TR202", stops:2,via1:"CGK",via2:"BNE",dur:900,price:132,ot:69,dep:"06:00"},
    {airline:"Philippines",      fn:"PR501", stops:2,via1:"HKG",via2:"BNE",dur:960,price:298,ot:72,dep:"10:00"},
  ],
  "JFK-SYD":[
    {airline:"Qantas",           fn:"QF12",  stops:0,         dur:1200,price:1820,ot:88,dep:"22:00"},
    {airline:"Qantas via LAX",   fn:"QF108", stops:1,via:"LAX",dur:1395,price:1450,ot:87,dep:"07:00"},
    {airline:"American via LAX", fn:"AA72",  stops:1,via:"LAX",dur:1410,price:1380,ot:83,dep:"06:00"},
    {airline:"United via LAX",   fn:"UA82",  stops:1,via:"LAX",dur:1440,price:1320,ot:80,dep:"08:00"},
    {airline:"Delta via LAX",    fn:"DL92",  stops:1,via:"LAX",dur:1455,price:1295,ot:81,dep:"07:30"},
    {airline:"Qantas via HNL",   fn:"QF110", stops:1,via:"HNL",dur:1470,price:1280,ot:85,dep:"08:00"},
    {airline:"Hawaiian via HNL", fn:"HA51",  stops:1,via:"HNL",dur:1500,price:1190,ot:82,dep:"09:00"},
    {airline:"ANA via NRT",      fn:"NH101", stops:1,via:"NRT",dur:1440,price:1540,ot:89,dep:"12:00"},
    {airline:"JAL via NRT",      fn:"JL5",   stops:1,via:"NRT",dur:1470,price:1580,ot:90,dep:"11:30"},
    {airline:"Korean via ICN",   fn:"KE81",  stops:1,via:"ICN",dur:1490,price:1420,ot:86,dep:"13:00"},
    {airline:"Cathay via HKG",   fn:"CX841", stops:1,via:"HKG",dur:1500,price:1490,ot:87,dep:"01:15"},
    {airline:"Singapore via SIN",fn:"SQ23",  stops:1,via:"SIN",dur:1555,price:1560,ot:92,dep:"23:59"},
    {airline:"Emirates via DXB", fn:"EK204", stops:1,via:"DXB",dur:1560,price:1680,ot:91,dep:"23:15"},
    {airline:"Qatar via DOH",    fn:"QR704", stops:1,via:"DOH",dur:1530,price:1620,ot:90,dep:"22:00"},
    {airline:"BA+Qantas via LHR",fn:"BA178", stops:2,via1:"LHR",via2:"SIN",dur:1680,price:1750,ot:85,dep:"22:10"},
    {airline:"LH+SQ via FRA",    fn:"LH401", stops:2,via1:"FRA",via2:"SIN",dur:1620,price:1590,ot:83,dep:"18:25"},
    {airline:"Air NZ via AKL",   fn:"NZ1",   stops:1,via:"AKL",dur:1560,price:1340,ot:84,dep:"22:30"},
    {airline:"Qantas via AKL",   fn:"QF4",   stops:1,via:"AKL",dur:1590,price:1260,ot:82,dep:"21:00"},
    {airline:"via LAX+HNL",      fn:"XX719", stops:2,via1:"LAX",via2:"HNL",dur:1740,price:1080,ot:76,dep:"06:00"},
    {airline:"via LAX+NAN",      fn:"XX720", stops:2,via1:"LAX",via2:"NAN",dur:1800,price:1140,ot:74,dep:"07:00"},
  ],
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function addMin(hhmm, mins) {
  const base = hhmm.replace(/\+\d+$/, "");
  const [h, m] = base.split(":").map(Number);
  const total = h * 60 + m + mins;
  const days = Math.floor(total / 1440);
  const rem = total % 1440;
  const rh = String(Math.floor(rem / 60)).padStart(2, "0");
  const rm = String(rem % 60).padStart(2, "0");
  return `${rh}:${rm}${days > 0 ? "+" + days : ""}`;
}

function fmtDur(m) { return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`; }

function addDays(dateStr, days) {
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const parts = dateStr.trim().split(/\s+/);
  const mon = months.indexOf(parts[0]);
  const day = parseInt(parts[1], 10);
  if (mon === -1 || isNaN(day)) return dateStr;
  const d = new Date(2025, mon, day + days);
  return `${months[d.getMonth()]} ${d.getDate()}`;
}

let seq = 100;
function build(t, from, to, date, isRT) {
  const id = ++seq;
  const priceJitter = Math.round((Math.random() * 60 - 30) / 5) * 5;
  const price = Math.max(49, t.price + priceJitter);
  const rtPrice = isRT ? Math.round(price * (1.72 + Math.random() * 0.16)) : undefined;
  const dur = t.dur + Math.floor(Math.random() * 15 - 7);
  const ot = Math.min(99, Math.max(60, t.ot + Math.floor(Math.random() * 6 - 3)));

  const legs = [];
  if (t.stops === 0) {
    legs.push({ from, to, flightNo: t.fn, dep: t.dep, arr: addMin(t.dep, dur), dur: fmtDur(dur) });
  } else if (t.stops === 1 && t.via) {
    const l1 = Math.round(dur * 0.55);
    const lay = 60 + Math.floor(Math.random() * 45);
    const l2 = dur - l1;
    const arr1 = addMin(t.dep, l1);
    const dep2 = addMin(t.dep, l1 + lay);
    legs.push({ from, to: t.via, flightNo: t.fn, dep: t.dep, arr: arr1, dur: fmtDur(l1), layoverAt: t.via, layoverMins: lay });
    legs.push({ from: t.via, to, flightNo: t.fn.replace(/(\d+)$/, n => +n + 1), dep: dep2, arr: addMin(dep2, l2), dur: fmtDur(l2) });
  } else {
    const via1 = t.via1 || t.via || "ORD";
    const via2 = t.via2 || "AMS";
    const l1 = Math.round(dur * 0.36);
    const l2 = Math.round(dur * 0.31);
    const l3 = Math.max(60, dur - l1 - l2);
    const lay1 = 55 + Math.floor(Math.random() * 35);
    const lay2 = 60 + Math.floor(Math.random() * 45);
    const arr1 = addMin(t.dep, l1);
    const dep2 = addMin(t.dep, l1 + lay1);
    const arr2 = addMin(dep2, l2);
    const dep3 = addMin(dep2, l2 + lay2);
    legs.push({ from, to: via1, flightNo: t.fn, dep: t.dep, arr: arr1, dur: fmtDur(l1), layoverAt: via1, layoverMins: lay1 });
    legs.push({ from: via1, to: via2, flightNo: t.fn + "A", dep: dep2, arr: arr2, dur: fmtDur(l2), layoverAt: via2, layoverMins: lay2 });
    legs.push({ from: via2, to, flightNo: t.fn + "B", dep: dep3, arr: addMin(dep3, l3), dur: fmtDur(l3) });
  }

  const retLegs = isRT ? legs.map(l => ({
    from: l.to, to: l.from,
    flightNo: l.flightNo.replace(/(\d+)$/, n => +n + 100),
    dep: addMin(l.dep, 85 + Math.floor(Math.random() * 90)),
    arr: addMin(l.arr, 65 + Math.floor(Math.random() * 60)),
    dur: l.dur,
    ...(l.layoverAt ? { layoverAt: l.from, layoverMins: l.layoverMins } : {}),
  })) : undefined;

  const defaultTemplates = ROUTES["JFK-LHR"];
  return {
    id, airline: t.airline, flightNo: t.fn,
    from, to, date,
    retDate: isRT ? addDays(date, 7 + Math.floor(Math.random() * 8)) : undefined,
    price, rtPrice,
    stops: t.stops,
    totalDuration: fmtDur(dur), durationMins: dur,
    onTimePercent: ot,
    legs, retLegs,
    fareRules: {
      changeFee:    price < 200 ? "Non-changeable" : price < 400 ? "$150 fee" : "Free changes",
      cancellation: price < 150 ? "Non-refundable" : price < 500 ? "Partial refund" : "Full refund",
      baggage:      t.airline.includes("Southwest") ? "2 bags free" : t.stops > 1 ? "1 bag $30" : "1 bag included",
      seatSelection: price < 100 ? "Paid only" : "Free at check-in",
    },
    seatsRemaining: Math.floor(Math.random() * 8) + 1,
    bookingClass: price < 150 ? "Q" : price < 350 ? "M" : price < 600 ? "Y" : "J",
  };
}

const DEFAULT_TEMPLATES = [
  {airline:"United",            fn:"UA100",stops:0,dur:480,price:350,ot:80,dep:"09:00"},
  {airline:"Delta",             fn:"DL102",stops:0,dur:500,price:375,ot:82,dep:"13:00"},
  {airline:"American Airlines", fn:"AA104",stops:0,dur:520,price:395,ot:84,dep:"18:30"},
  {airline:"United",            fn:"UA200",stops:1,via:"ORD",dur:660,price:280,ot:75,dep:"11:00"},
  {airline:"KLM",               fn:"KL202",stops:1,via:"AMS",dur:690,price:305,ot:78,dep:"14:00"},
  {airline:"Lufthansa",         fn:"LH204",stops:1,via:"FRA",dur:720,price:318,ot:79,dep:"16:30"},
  {airline:"Qatar Airways",     fn:"QR206",stops:1,via:"DOH",dur:760,price:342,ot:83,dep:"20:00"},
  {airline:"United",            fn:"UA300",stops:2,via1:"ORD",via2:"AMS",dur:840,price:199,ot:70,dep:"07:00"},
  {airline:"Delta",             fn:"DL302",stops:2,via1:"ATL",via2:"MAD",dur:870,price:225,ot:71,dep:"08:30"},
  {airline:"British Airways",   fn:"BA400",stops:0,dur:505,price:410,ot:86,dep:"06:30"},
  {airline:"Air France",        fn:"AF402",stops:1,via:"CDG",dur:705,price:330,ot:80,dep:"09:45"},
  {airline:"Turkish Airlines",  fn:"TK404",stops:1,via:"IST",dur:750,price:348,ot:77,dep:"19:10"},
  {airline:"Virgin Atlantic",   fn:"VS500",stops:0,dur:495,price:388,ot:83,dep:"15:15"},
  {airline:"Swiss",             fn:"LX502",stops:1,via:"ZRH",dur:715,price:336,ot:81,dep:"17:20"},
  {airline:"Cathay Pacific",    fn:"CX602",stops:1,via:"HKG",dur:820,price:365,ot:82,dep:"22:15"},
];

// ─── Route handlers ───────────────────────────────────────────────────────────

function handleHealth() {
  return respond(200, {
    service:  'SkyRoute API',
    status:   'ok',
    version:  process.env.DEPLOY_VERSION ?? 'dev',
    stage:    process.env.STAGE          ?? 'local',
    region:   process.env.AWS_REGION     ?? 'us-east-1',
    routes:   Object.keys(ROUTES).length,
    airports: Object.keys(AIRPORTS).length,
    deployed: new Date().toISOString(),
  });
}

function handleAirports() {
  return respond(200, Object.entries(AIRPORTS).map(([code, a]) => ({ code, ...a })));
}

function handleRoutes() {
  const routes = Object.entries(ROUTES).map(([key, templates]) => {
    const [from, to] = key.split("-");
    const prices = templates.map(t => t.price);
    const avgOnTime = Math.round(templates.reduce((sum, t) => sum + t.ot, 0) / templates.length);
    return {
      id: key.toLowerCase(),
      from, to,
      label: `${AIRPORTS[from]?.city || from} → ${AIRPORTS[to]?.city || to}`,
      minPrice: Math.min(...prices),
      optionCount: templates.length,
      avgOnTime,
      stopMix: {
        nonstop: templates.filter(t => t.stops === 0).length,
        oneStop: templates.filter(t => t.stops === 1).length,
        twoPlus: templates.filter(t => t.stops >= 2).length,
      },
      isRT: true,
    };
  });
  return respond(200, { routes });
}

function handleFlights(qs) {
  const { from, to, date = "Mar 12", rt = "false" } = qs;
  if (!from || !to) return respond(400, { error: "from and to required" });
  const F = from.toUpperCase(), T = to.toUpperCase();
  if (!AIRPORTS[F]) return respond(404, { error: `Unknown airport: ${F}` });
  if (!AIRPORTS[T]) return respond(404, { error: `Unknown airport: ${T}` });
  const isRT = rt === "true";
  const templates = ROUTES[`${F}-${T}`] || DEFAULT_TEMPLATES;
  const itineraries = templates
    .map(t => build(t, F, T, date, isRT))
    .sort((a, b) => a.stops - b.stops || a.price - b.price);
  return respond(200, {
    query: { from: F, to: T, date, isRT },
    fromAirport: { code: F, ...AIRPORTS[F] },
    toAirport:   { code: T, ...AIRPORTS[T] },
    count: itineraries.length,
    itineraries,
    generatedAt: new Date().toISOString(),
  });
}

async function handleClaude(body) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return respond(500, { error: "ANTHROPIC_API_KEY not configured on server" });
  let payload;
  try { payload = typeof body === 'string' ? JSON.parse(body) : (body ?? {}); }
  catch { return respond(400, { error: "Invalid JSON body" }); }
  const { system = "", userMsg, stream } = payload;
  try {
    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type":      "application/json",
        "x-api-key":         apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model:      "claude-sonnet-4-5",
        max_tokens: 512,
        system,
        messages:   [{ role: "user", content: userMsg }],
      }),
    });
    if (!upstream.ok) {
      const err = await upstream.text();
      return respond(upstream.status, { error: err });
    }
    const data = await upstream.json();
    return respond(200, data);
  } catch (e) {
    return respond(500, { error: e.message });
  }
}

// ─── Lambda entry point ───────────────────────────────────────────────────────

export const handler = async (event) => {
  const method = (
    event.requestContext?.http?.method ??
    event.httpMethod ??
    'GET'
  ).toUpperCase();

  const path = event.rawPath ?? event.path ?? '/';
  const qs   = event.queryStringParameters ?? {};

  if (method === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

  if (path === '/' || path === '/health')   return handleHealth();
  if (path === '/api/airports')             return handleAirports();
  if (path === '/api/routes')               return handleRoutes();
  if (path === '/api/flights')              return handleFlights(qs);
  if (path === '/api/claude' && method === 'POST') return handleClaude(event.body);

  return respond(404, { error: 'Not found', path });
};
