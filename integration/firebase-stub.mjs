// Loaded only by the disposable API processes in isolation.mjs.
globalThis.fetch=async url=>{
 if(url!=='https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=mock')throw Error('Unexpected network request');
 return Response.json({users:[{localId:'test',email:'test@example.com',emailVerified:true,providerUserInfo:[{providerId:'google.com'}]}]});
};
