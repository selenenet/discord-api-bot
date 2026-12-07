'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {syncGuildCommands,resolvePollArchive}=require('../src/guild-registration');

test('preserved commands: normalize Discord defaults, update changed and add missing only',async()=>{
  const base={name:'panel',description:'view',options:[{type:3,name:'name',description:'role'}]};
  const existing=[{...base,id:'1',version:'2',application_id:'3',type:1,nsfw:false,
    default_member_permissions:null,options:[{...base.options[0],required:false,autocomplete:false,choices:[]}]},
    {name:'target',type:2,description:''},{name:'legacy',type:3}];
  const desired=[base,{name:'target',type:2,default_member_permissions:'8'},{name:'target',type:3}];
  const writes=[];
  const rest={get:async()=>existing,post:async(_,request)=>writes.push(request.body)};
  assert.equal(await syncGuildCommands(rest,'route',desired),2);
  assert.deepEqual(writes,desired.slice(1));
  existing.splice(1,1,...writes);
  assert.equal(await syncGuildCommands(rest,'route',desired),0);
});

test('restricted guild starts without polls and can use a separately configured private archive',()=>{
  const restricted={DISCORD_RESTRICT_GUILDS:'1'};
  assert.equal(resolvePollArchive(restricted,['business']).channelId,null);
  assert.throws(()=>resolvePollArchive({...restricted,DISCORD_POLL_ARCHIVE_CHANNEL_ID:'channel'},['business']),/配对/);
  assert.deepEqual(resolvePollArchive({...restricted,DISCORD_POLL_ARCHIVE_GUILD_ID:'private',DISCORD_POLL_ARCHIVE_CHANNEL_ID:'channel'},['business']),
    {guildId:'private',channelId:'channel'});
  assert.ok(resolvePollArchive({},[]).channelId);
});
