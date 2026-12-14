// VeloPix sudah berpindah ke /VeloPix/. Worker lama ini buang dirinya sendiri.
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>{e.waitUntil(self.registration.unregister().then(()=>self.clients.matchAll({type:'window'})).then(cs=>Promise.all(cs.map(c=>c.navigate('/VeloPix/').catch(()=>{})))))});
