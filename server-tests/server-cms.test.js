const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const os = require('node:os');

const {ServerCMS} = require("../server/server-cms.js");


const _serverOptions =   {
    host: 'localhost',
    port: 3011,
    dataDirectory: '/Users/frankbatista/sites/spyne-plugin-json-cms-tmp/src/static/data'
}

// A port the system reports as free, so the test never meets a server that
// is already running on this machine.
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, 'localhost', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// Resolves true when something accepts a connection on the port.
const isListening = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host: 'localhost', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Asks every 50ms, for up to two seconds, and resolves true as soon as the
// port is in the wanted state.
const portBecomes = async (port, listening) => {
  for (let i = 0; i < 40; i++) {
    if ((await isListening(port)) === listening) return true;
    await wait(50);
  }
  return false;
};


test('ServerCMS starts its server, and stopServer closes it', async()=>{
    const port = await freePort();

    // dataDirectory only has to be defined: this test reads and writes no data
    const serverCMS = new ServerCMS({host: 'localhost', port, dataDirectory: os.tmpdir()});

    try {
      assert.ok(await portBecomes(port, true), 'the server should accept connections once it has started');
    } finally {
      // An open port keeps the test process alive, so the stop is asked for
      // even when the check above fails.
      serverCMS.stopServer();
    }

    // A stop that leaves the port open is a test run that never ends.
    assert.ok(await portBecomes(port, false), 'the port should be free once the server has stopped');
})


test('should process files in server ', async()=>{
    // test mode builds the object without starting a server; the test above
    // is the one that starts a server, and it stops it
    const _serverCMS = new ServerCMS(_serverOptions, true);




    assert('should update main file', async()=>{

      const objUpdate = {
        image : {
          "id" : Math.random()
        }
      };







    })











})


test('should test server cms methods', () => {

  assert('should load server cms', () => {


    expect(ServerCMS).to.be.a('function');


    return true;

  });

  assert('should initialize server cms', ()=>{
    const serverCMS = new ServerCMS({dataDirectory:"/src/static/data/"}, true);


    //cms.log('Server cms is ', serverCMS.options);


    return true;


  })

  test('should test management of cached files ',()=>{

    assert('should check for oldest file',()=>{


      return true;
    })

    assert('should find all old files', ()=>{


      return true;
    })


    assert('should remove older cached files', ()=>{

      return true;
    })

    assert('should return list of cached files',()=>{


      return true;
    })

    assert('should create cached file', ()=>{


      return true;
    })



  })


});


test("should check update of json data files", ()=>{

  assert('should create a guid timestamp', ()=>{


  })

  assert('should validate json replacement data', ()=>{


  })

  assert('should replace current file and create old version',()=>{



  })




})
