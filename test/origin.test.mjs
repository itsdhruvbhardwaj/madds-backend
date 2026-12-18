import test from 'node:test';
import assert from 'node:assert/strict';
import {allowedOrigin} from '../src/shared/origin.mjs';

test('Render accepts the exact Socials origin and rejects lookalikes',()=>{
 const primary='https://example.onrender.com';
 const socials='https://socials.maddsofficial.com';
 assert.equal(allowedOrigin(primary,primary,true),true);
 assert.equal(allowedOrigin(socials,primary,true),true);
 for(const value of [undefined,'null',socials+'.invalid','http://socials.maddsofficial.com']){
  assert.equal(allowedOrigin(value,primary,true),false);
 }
 assert.equal(allowedOrigin(socials,primary,false),false);
});
