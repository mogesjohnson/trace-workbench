'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {WinappBackend,BackendError}=require('../src/computer/winapp-backend.cjs');
const {parseAction,validateAction,actionSupport,compatibleSupport}=require('../src/computer/action-contract.cjs');
const {createComputerServer}=require('../src/computer/server.cjs');
const {createTraceProvider,TOOL_NAMES}=require('../src/method/trace-adapter.cjs');
const {Client,InMemoryTransport}=require('@modelcontextprotocol/client');
const rect={x:10,y:20,width:100,height:100},window={id:'1234',pid:456,processName:'fixture',bounds:rect};
const action=name=>({type:'accessibility_action',elementId:'field',action:name});
function fixture(){
  const control={selector:'field',name:'Same label',type:'Custom',automationId:'bound',className:'Fixture',isEnabled:true,...rect,expandState:'collapsed'},calls=[];
  const state={control,duplicate:false,blocked:false,invokeError:false};
  const backend=new WinappBackend({run:async()=>{throw Error('No unsupervised calls');},supervisor:{ready:true,async run(provider,args,options){
    calls.push({provider,args,options});let value;
    const tree={hwnd:'1234',pid:456,windows:[{hwnd:1234,coordinateSpace:'physical-screen-pixels',elements:[{selector:'root',type:'Window',...rect,children:[{...control},...(state.duplicate?[{...control}]:[])]}]}]};
    if(provider==='bridge'&&args[0]==='tree')value=tree;
    else if(provider==='bridge')value={hwnd:'1234',pid:456,frameBounds:rect,windowBounds:rect,minimized:false,enabled:!state.blocked,foreground:true};
    else if(args[1]==='status')value={hwnd:1234,processId:456,processName:'fixture',coordinateSpace:'physical-screen-pixels'};
    else if(args[1]==='inspect')value=tree;
    else {assert.equal(args[1],'invoke');if(state.invokeError)throw new BackendError('unsupported_pattern','Pattern changed after admission.');value={hwnd:1234};}
    return {stdout:JSON.stringify(value),stderr:'',exitCode:0};
  }}});
  const snapshot=async()=>({...await backend.inspect(window),window,bounds:rect,uiaBounds:rect,frameBounds:rect,nativeWindowBounds:rect});
  return {backend,state,calls,snapshot};
}
test('secondary actions come only from enabled direct pattern state, never labels/invokable/scroll hints',async()=>{
  const f=fixture();
  for(const [fields,expected]of [[{expandState:'collapsed'},['expand']],[{expandState:'expanded'},['collapse']],
    [{expandState:null,toggleState:'indeterminate'},['toggle']],[{expandState:null,toggleState:null,isInvokable:true,scrollDir:'vh'},[]],
    [{expandState:'collapsed',isEnabled:false},[]]]){
    Object.assign(f.state.control,{toggleState:null,isEnabled:true},fields);
    assert.deepEqual((await f.snapshot()).elements.find(e=>e.id==='field').secondaryActions,expected);
  }
});
test('observed exact actions dispatch explicit no-fallback invoke options under supervision',async()=>{
  for(const name of ['expand','collapse','toggle']){
    const f=fixture();Object.assign(f.state.control,{expandState:name==='collapse'?'expanded':name==='expand'?'collapsed':null,toggleState:name==='toggle'?'off':null});
    const snapshot=await f.snapshot();validateAction(action(name),snapshot);
    const result=await f.backend.act({window,observation:snapshot,action:action(name)});
    const native=f.calls.find(c=>c.args[1]==='invoke');
    assert.deepEqual(native.args,['ui','invoke','--json','-w','1234','--action',name,'--','field']);
    assert.equal(native.options.mutating,true);assert.equal(result.transport,'exact-uia-pattern');
  }
});
test('changed patterns, duplicate IDs, changed binding, disabled controls and blocked parents reject before primary dispatch',async()=>{
  for(const mutate of [f=>f.state.control.expandState='expanded',f=>f.state.duplicate=true,f=>f.state.control.automationId='replacement',
    f=>f.state.control.className='replacement',f=>f.state.control.isEnabled=false,f=>f.state.blocked=true]){
    const f=fixture(),snapshot=await f.snapshot();mutate(f);
    await assert.rejects(f.backend.act({window,observation:snapshot,action:action('expand')}),e=>e.details.outcome==='not_dispatched');
    assert.equal(f.calls.some(c=>c.args[1]==='invoke'||c.args[0]==='activate'),false);
  }
  const f=fixture(),snapshot=await f.snapshot();f.backend.supervisor.ready=false;
  await assert.rejects(f.backend.act({window,observation:snapshot,action:action('expand')}),{code:'supervision_required'});
  f.backend.supervisor.ready=true;f.state.invokeError=true;
  await assert.rejects(f.backend.act({window,observation:snapshot,action:action('expand')}),e=>e.details.outcome==='unknown');
  assert.throws(()=>validateAction(action('collapse'),snapshot),{code:'unsupported_action'});
  assert.throws(()=>validateAction(action('expand'),{elements:[snapshot.elements[1],snapshot.elements[1]]}),{code:'unsupported_action'});
  const changed=fixture();Object.assign(changed.state.control,{expandState:null,toggleState:'off'});const old=await changed.snapshot();changed.state.control.toggleState='on';
  await assert.rejects(changed.backend.act({window,observation:old,action:action('toggle')}),{code:'stale_element'});
  assert.equal(changed.calls.some(c=>c.args[1]==='invoke'||c.args[0]==='activate'),false);
});
test('MCP strict schema and shared parser admit only the bounded named actions; legacy support stays truthful',async t=>{
  const received=[],controller=Object.fromEntries(['doctor','listWindows','openSession','observe','closeSession','close'].map(n=>[n,async()=>({})]));
  controller.act=async value=>{received.push(value);return{};};
  const[a,b]=InMemoryTransport.createLinkedPair(),server=createComputerServer({controller});await server.connect(b);
  const client=new Client({name:'secondary-test',version:'1'});await client.connect(a);t.after(async()=>{await client.close();await server.close();});
  for(const name of ['expand','collapse','toggle','select','scroll_into_view'])assert.notEqual((await client.callTool({name:'trace_computer_act',arguments:{sessionId:'s',observationId:'o',action:action(name)}})).isError,true);
  for(const payload of [action('scroll_down'),action('add_to_selection'),{...action('toggle'),fallback:true},{...action('expand'),x:1}]){
    assert.throws(()=>parseAction(payload));assert.equal((await client.callTool({name:'trace_computer_act',arguments:{sessionId:'s',observationId:'o',action:payload}})).isError,true);
  }
  assert.equal(received.length,5);
  const support=actionSupport();delete support.actions.accessibility_action;assert.equal(compatibleSupport(support),true);
  const provider=createTraceProvider({app:'fixture',windowId:'1',tools:TOOL_NAMES.map(name=>({name,inputSchema:{}})),callTool:async()=>({structuredContent:{ready:true,support}})});
  assert.equal((await provider.doctor()).ready,true);assert.equal(provider.constraints.nativeSupport.actions.accessibility_action,undefined);
  const invalid=actionSupport();invalid.actions.accessibility_action.fallback=true;assert.equal(compatibleSupport(invalid),false);
});
test('focus is offered for enabled text fields without being listed, and never falls back to the engine', async () => {
  const observation = item => ({ elements: [{ id: 'field', enabled: true, secondaryActions: [], ...item }] });
  for (const controlType of ['Edit', 'Document', 'ComboBox']) assert.equal(validateAction(action('focus'), observation({ controlType })).action, 'focus');
  for (const item of [{ controlType: 'Button' }, { controlType: 'ListItem' }, { controlType: 'TabItem' }, { controlType: 'Edit', enabled: false }])
    assert.throws(() => validateAction(action('focus'), observation(item)), error => ['unsupported_action', 'unknown_element'].includes(error.code));
  // Without a proper receipt the outcome is unknown; a control the bridge cannot serve is refused. No engine verb runs in either case.
  for (const [serve, code, outcome] of [[null, 'invalid_native_response', 'unknown'], [{ performed: true, operation: 'setfocus' }, null],
    [new BackendError('uia_not_served', 'Not served.'), 'unsupported_action', 'not_dispatched']]) {
    const f = fixture(); f.state.control.type = 'Edit'; const snapshot = await f.snapshot(), run = f.backend.supervisor.run, asked = [];
    f.backend.supervisor.run = async (provider, args, options) => {
      if (provider !== 'bridge' || args[0] !== 'setfocus') return run(provider, args, options);
      asked.push([args, options.mutating]); if (serve instanceof Error) throw serve;
      return { stdout: JSON.stringify({ hwnd: '1234', pid: 456, ...serve }), stderr: '', exitCode: 0 };
    };
    const request = f.backend.act({ window, observation: snapshot, action: action('focus') });
    if (code) await assert.rejects(request, error => error.code === code && error.details?.outcome === outcome); else assert.equal((await request).engine, 'public-uia');
    assert.deepEqual(asked, [[['setfocus', '1234', '456', 'field', 'Edit', 'Same label'], true]]);
    assert.equal(f.calls.some(call => call.provider !== 'bridge' && ['invoke', 'focus', 'set-value', 'send-keys', 'click'].includes(call.args[1])), false);
  }
});
test('select, select_text and drag paths are bounded and tied to the observed control and window', () => {
  const seen = item => ({ bounds: { width: 100, height: 100 }, elements: [{ id: 'field', enabled: true, secondaryActions: [], ...item }] });
  for (const controlType of ['ListItem', 'TabItem', 'TreeItem', 'DataItem', 'RadioButton']) assert.equal(validateAction(action('select'), seen({ controlType })).action, 'select');
  assert.throws(() => validateAction(action('select'), seen({ controlType: 'Button' })), { code: 'unsupported_action' });
  assert.equal(validateAction(action('scroll_into_view'), seen({ controlType: 'Button' })).action, 'scroll_into_view');
  const words = { type: 'select_text', elementId: 'field', text: 'two words' };
  assert.equal(validateAction(words, seen({ controlType: 'Edit' })).text, 'two words');
  assert.throws(() => validateAction(words, seen({ controlType: 'Button' })), { code: 'unsupported_action' });
  for (const bad of [{ ...words, text: '' }, { ...words, occurrence: 0 }, { ...words, occurrence: 101 }, { ...words, text: 'x'.repeat(1025) }]) assert.throws(() => parseAction(bad), { code: 'invalid_action' });
  const drag = { type: 'drag', fromX: 1, fromY: 1, toX: 9, toY: 9 };
  assert.equal(validateAction({ ...drag, path: [{ x: 5, y: 1 }] }, seen({})).path.length, 1);
  for (const path of [[], Array(31).fill({ x: 1, y: 1 }), [{ x: 1 }], [{ x: 1, y: 1, z: 1 }], [{ x: 1.5, y: 1 }]]) assert.throws(() => parseAction({ ...drag, path }));
  assert.throws(() => validateAction({ ...drag, path: [{ x: 100, y: 1 }] }, seen({})), { code: 'invalid_coordinates' });
});

test('find_item is bounded and tied to one observed enabled list', () => {
  const seen = item => ({ bounds: { width: 100, height: 100 }, elements: [{ id: 'list', enabled: true, secondaryActions: [], controlType: 'List', ...item }] });
  const find = { type: 'find_item', elementId: 'list', name: 'row 85' };
  assert.equal(validateAction(find, seen({})).name, 'row 85'); assert.equal(validateAction({ ...find, select: true }, seen({ controlType: 'Tree' })).select, true);
  for (const [item, code] of [[{ controlType: 'Button' }, 'unsupported_action'], [{ enabled: false }, 'unknown_element'], [{ id: 'other' }, 'unknown_element']]) assert.throws(() => validateAction(find, seen(item)), { code });
  for (const bad of [{ ...find, name: '' }, { ...find, name: 'a\0' }, { ...find, name: 'x'.repeat(1025) }, { ...find, select: 'yes' }, { ...find, open: true }]) assert.throws(() => parseAction(bad), { code: 'invalid_action' });
});

// Live, a path of more than two points was refused: the contract allowed 30, the bridge's cover check four points in all.
test('the bridge checks every point of the longest drag path for covering windows', async () => {
  const fs = require('node:fs'), path = require('node:path'), { LIMITS } = require('../src/computer/action-contract.cjs');
  const longest = 3 + 2 * (LIMITS.pathPoints + 2);
  for (const [file, verb] of [['Related.cs', 'HitTest'], ['Uia.cs', 'ElementsAt']]) {
    const source = fs.readFileSync(path.join(__dirname, '../native/TraceWindowBridge', file), 'utf8');
    const bound = source.slice(source.indexOf(`void ${verb}(`)).match(/args\.Length is < 5 or > (\d+)/);
    assert.ok(bound && Number(bound[1]) >= longest, `${verb} takes ${bound?.[1]} arguments, the longest path needs ${longest}`);
  }
});
