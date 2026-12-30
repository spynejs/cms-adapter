#!/usr/bin/env node
const R = require('ramda');
const fs = require('fs');

const bodyParser = require('body-parser');
// create application/json parser
const jsonParser = bodyParser.json()
const prettier = require('prettier');

// create application/x-www-form-urlencoded parser
const urlencodedParser = bodyParser.urlencoded({ extended: false })
const cors = require('cors');
const fse = require('fs-extra');
const path = require('path');
const express = require('express');
const mustacheExpress = require('mustache-express');
const {SnapshotsManager} = require('./src/snapshots-manager');
const {SnapshotsContainerView} = require('./dom-renders/snapshots-container-view');
const {mountMockEndpoint} = require('./src/utils/mock-endpoint');
const {corsOrigin, requireAllowedOrigin, refuseCrossSite, refuseForeignHost} = require('./src/utils/local-origin');
//cms.log("RAMDA TEST IS ");

let _app = express();

const _serverOptions = {
  inflate: true,
  type: 'text/plain',
  limit: "25mb"
};
let _host = 'localhost';
let _port = 9010;
let _dataDirectory = '/';
let _snapshotsManager = new SnapshotsManager();

class ServerApp{


  constructor(serverOptions, autoStart=false) {


     _host =          serverOptions.host || _host;
     _port =          serverOptions.port || _port;
     _dataDirectory = serverOptions.dataDirectory || _dataDirectory;

     // First of all, before a body is read: every address of this server
     // answers only a request that was sent to it under a local name.
     _app.use(refuseForeignHost);
     _app.use(bodyParser.raw(_serverOptions));
     // Only a page on this machine, or an origin added through
     // SPYNE_CMS_ALLOWED_ORIGINS, is answered with CORS headers.
     _app.use(cors({origin: corsOrigin}));
   // _app.set('view engine', 'ejs');

    _app.engine('mustache', mustacheExpress());

    _app.set('view engine', 'mustache');
    _app.set('views', __dirname + '/views');

    _app.use(express.urlencoded({ extended: false, limit:"25mb" }));
    _app.use(express.static(path.join(__dirname, 'public')));


    if (autoStart===true) {
      this.startServer();
    }

  }

  get app(){
    return _app;
  }


  startServer(){
    this._server =  _app.listen(_port, _host, function(err){
      if (err) console.log(err);
      //console.log("Server listening on PORT", _port);
    });
    _app.get("/", this.appGetAdminPage);
    _app.get("/snapshot/:snapshotId", this.appGetSnapshotData);
    // The two routes that write. A save needs the Origin of an allowed page;
    // a revert is a GET, so it turns away what a browser sends from another site.
    _app.get("/revert/:snapshotId", refuseCrossSite, this.appPostRevertDataBySnapshotId);
    _app.post('/update', requireAllowedOrigin, this.appPostUpdateDataFiles);

    mountMockEndpoint(_app);



  }

  stopServer(){
    const onServerClosed = ()=>console.log("SPYNE CMS SERVER CLOSED");
    // Close now. This used to wait for a SIGTERM, so the port stayed open
    // after the caller asked for a stop and the process could not exit.
    if (this._server){
      this._server.close(onServerClosed);
    }
  }


  async appPostUpdateDataFiles(req, res, buf){



    try{

      const {body} = req;
      const bodyIsEmpty = R.isEmpty(body);



      if (bodyIsEmpty){
        res.send('BODY IS EMPTY!');
        return;
      }
      const bufferBody = body.toString('utf8');
      const bodyJSON = JSON.parse(bufferBody);
      //console.log("buffer body is ",_dataDirectory,bodyJSON);

      // Each fileName has to be a file that is already in the data directory.
      // A list with a name that is not is refused before anything is written.
      const refusal = _snapshotsManager.checkFilesList(bodyJSON);
      if (refusal !== undefined){
        res.status(refusal.status).json({updated: false, error: refusal.error});
        return;
      }

      let filesResult;
      try{
        filesResult = await _snapshotsManager.updateFiles(bodyJSON);

      } catch(e){
        console.log("snapshot in server app went awry")
      }

      // The data connector makes the same check before it writes, and says so
      // when it refuses: that is never answered as an update.
      if (filesResult !== undefined && filesResult.rendered === false){
        res.status(400).json({updated: false, error: filesResult.error});
        return;
      }

       res.status(200).json({updated: true })

    } catch(e){
      console.log("ERROR ON POST BODY ",e);
      // A body that cannot be read as JSON used to get no answer at all.
      if (res.headersSent !== true){
        res.status(400).json({updated: false, error: 'The body must be JSON, sent as text/plain.'});
      }
    }

  }


  async appPostRevertDataBySnapshotId(req, res){
    const {snapshotId} = req.params;
    let msg = 'not updated';

    // The id has to name a saved version; one with a folder in it is refused.
    const refusal = _snapshotsManager.checkSnapshotId(snapshotId);
    if (refusal !== undefined){
      res.status(refusal.status).json({msg, error: refusal.error});
      return;
    }

    try{
       const revertResult = await _snapshotsManager.revertMainFile(snapshotId);
      msg = revertResult !== undefined && revertResult.rendered === false ? 'not updated' : 'updated';
    } catch(e){
      msg = "error while updating";
    }
    res.json({msg,snapshotId});
  }


  async appGetSnapshotData(req, res){
    const {snapshotId} = req.params

    // The id has to name a saved version; one with a folder in it is refused.
    const refusal = _snapshotsManager.checkSnapshotId(snapshotId);
    if (refusal !== undefined){
      res.status(refusal.status).json({error: refusal.error});
      return;
    }

    try{
      const snapshotData = await _snapshotsManager.getSnapshotDataById(snapshotId);
      const jsonObj = JSON.parse(snapshotData, null, 8);
       res.send(jsonObj);
    } catch(e){
       res.send("get snap shot error id ",e);
    }
 }

 async appGetAdminPage(req, res){
    try {
      const snapshotsListArr =  _snapshotsManager.listSnapshots();
      const snapshotsDomItems = SnapshotsContainerView.mapSnapshotsDataToDomItems(snapshotsListArr);
     // cms.log("snap shots list ",JSON.stringify(snapshotsListArr));
      res.render('index', {snapshotsDomItems});
    } catch(e){
      console.log('load index page error ',e);
    }
  }
}





module.exports = {ServerApp}
