/* ====================================================================
 *  The bridge.
 *
 *  The page was written to talk to Google through google.script.run. It
 *  still is, and not a line of it had to change: this gives it the same
 *  object, and posts to this server instead.
 *
 *  It keeps the shape exactly — withSuccessHandler and withFailureHandler
 *  returning the runner so calls can be chained, and the failure handler
 *  receiving something with a .message — because the page relies on all of
 *  it, including the places that depend on a failure arriving rather than
 *  an exception being thrown.
 * ==================================================================== */
(function(){
  var ENDPOINT = '/api';

  function call(name, args, onOk, onErr){
    var body;
    try {
      body = JSON.stringify({ fn: name, args: args });
    } catch (e){
      // Something in the arguments cannot be sent — a DOM node, a cycle.
      // Saying so is far better than a request that fails with no reason.
      if (onErr) onErr({ message: 'That could not be sent to the server: ' + e.message });
      return;
    }

    fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body,
      credentials: 'same-origin'
    }).then(function(res){
      return res.json().catch(function(){
        throw new Error('The server answered with something that was not an answer (' +
                        res.status + ').');
      });
    }).then(function(payload){
      if (payload && payload.ok){ if (onOk) onOk(payload.value); return; }
      var msg = (payload && (payload.error || payload.message)) || 'Something went wrong';
      if (onErr) onErr({ message: msg });
      else throw new Error(msg);
    }).catch(function(e){
      // A dropped connection, the server restarting, the laptop asleep.
      var msg = (e && e.message) ? e.message : 'The server could not be reached';
      if (/Failed to fetch|NetworkError|Load failed/i.test(msg)){
        msg = 'The server could not be reached. Check the connection and try again.';
      }
      if (onErr) onErr({ message: msg });
    });
  }

  function runner(){
    var onOk = null, onErr = null;
    var proxy = new Proxy({}, {
      get: function(target, prop){
        if (prop === 'withSuccessHandler') return function(f){ onOk = f; return proxy; };
        if (prop === 'withFailureHandler') return function(f){ onErr = f; return proxy; };
        if (prop === 'withUserObject') return function(){ return proxy; };
        if (typeof prop !== 'string') return undefined;
        return function(){
          call(prop, Array.prototype.slice.call(arguments), onOk, onErr);
          return proxy;
        };
      }
    });
    return proxy;
  }

  // A fresh runner for every call, so two calls in flight cannot end up
  // sharing one another's handlers.
  window.google = window.google || {};
  window.google.script = {
    get run(){ return runner(); },
    host: { close: function(){}, setWidth: function(){}, setHeight: function(){},
            origin: window.location.origin },
    url: { getLocation: function(cb){ cb({ parameter: {}, hash: '' }); } },
    history: { push: function(){}, replace: function(){}, setChangeHandler: function(){} }
  };
})();
