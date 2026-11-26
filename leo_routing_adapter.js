"use strict";
// 当前项目的数据适配层。原页面的 CSS、DOM、底图、绘图、显隐、颜色和对比交互均保留。
// config.json 提供实际星座和城市映射；steps.jsonl 提供执行后快照，绝不重跑策略。
const embeddedRuns = /*__RUN_DATA__*/[];
let projectScenario = null;
let projectPathField = 'service_path';
const projectEpoch = 0;

function projectPreset(scenario) {
    const c = scenario.constellation;
    return {name:'当前项目配置', planes:c.planes, satsPerPlane:c.satellites_per_plane,
        phaseFactor:c.phase_factor, inclinationDeg:c.inclination_deg, altitudeKm:c.altitude_km,
        evidence:'来自实验 config.json；节点从 0 编号，时间为相对仿真秒'};
}

function projectActivate(scenario) {
    projectScenario = scenario;
    constellation = projectPreset(scenario);
    renderConstellationInfo();
    const byName = new Map(scenario.stations.map(s=>[s.station_name,s]));
    groundStations = [];
    // 保留原模板按源宿对控制地面站的机制；同一城市可以属于多个需求对。
    for (const pair of scenario.pairs) {
        for (const [key,role] of [['source_station','source'],['destination_station','target']]) {
            const s=byName.get(pair[key]);
            if(!s)throw new Error(`找不到城市 ${pair[key]}`);
            groundStations.push({pairName:pair.pair_name,role,name:s.station_name,aliases:[],
                latDeg:Number(s.latitude_deg),lonDeg:Number(s.longitude_deg)});
        }
    }
    prepareGroundStations(groundStations); renderGroundStationControls();
}

// 与 CircularConstellation.position_eci_m 和 GroundAccessGeometry.positions 使用同一公式。
// 旧模板的 STK 历元/GMST 初相位不能用于本项目；角度由保存的格林尼治角与自转率给定。
updateSatellites = function() {
    if(!projectScenario){satellites=[];return;}
    const c=projectScenario.constellation,t=(currentTime.getTime()-projectEpoch)/1000;
    const earthAngle=(projectScenario.initial_greenwich_angle_deg??0)*Math.PI/180+
        (projectScenario.earth_rotation_rate??7.2921150e-5)*t;
    const radius=c.earth_radius_km+c.altitude_km,inc=c.inclination_deg*Math.PI/180;
    const motion=Math.sqrt(c.mu_km3_s2/radius**3);
    satellites=[];
    for(let plane=0;plane<c.planes;plane++)for(let index=0;index<c.satellites_per_plane;index++){
        const raan=2*Math.PI*plane/c.planes;
        const angle=2*Math.PI*index/c.satellites_per_plane+2*Math.PI*c.phase_factor*plane/(c.planes*c.satellites_per_plane)+motion*t;
        const x=Math.cos(raan)*Math.cos(angle)-Math.sin(raan)*Math.cos(inc)*Math.sin(angle);
        const y=Math.sin(raan)*Math.cos(angle)+Math.cos(raan)*Math.cos(inc)*Math.sin(angle);
        const z=Math.sin(inc)*Math.sin(angle);
        satellites.push({id:plane*c.satellites_per_plane+index,plane,index,lat:Math.asin(z),
            lon:Math.atan2(-Math.sin(earthAngle)*x+Math.cos(earthAngle)*y,Math.cos(earthAngle)*x+Math.sin(earthAngle)*y)});
    }
};

parseSatelliteId = value => {
    const match=String(value??'').trim().match(/^(?:(?:SAT|STARLINK)[_-]?)?(\d+)$/i);
    return match?Number(match[1]):null;
};
doSearch = function(){
    const id=parseSatelliteId(document.getElementById('inpSearch').value);
    if(id===null||id<0||id>=satellites.length){searchedSatId=null;alert(`请输入 0 到 ${satellites.length-1} 之间的卫星编号`);}
    else searchedSatId=id;
    draw();
};
formatDate = date => `仿真时间 ${(date.getTime()/1000).toFixed(3)} 秒`;
parseDateString = value => {const n=Number(value);return Number.isFinite(n)&&n>=0?new Date(n*1000):null;};

function projectRoute(flow,time,scenario){
    const n=scenario.constellation.planes*scenario.constellation.satellites_per_plane;
    const name=id=>id<n?`SAT-${id}`:scenario.stations[id-n]?.station_name??String(id);
    // Edge 四元组按无向规范编号存储，必须从源节点逐跳确定方向，不能直接取 e[0]。
    const ids=[];let at=flow.source_node;
    if(at<n)ids.push(at);
    const path=flow[projectPathField]||[];
    for(const edge of path){
        if(edge.length!==4||!edge.every(Number.isInteger))throw new Error('路径终端对必须为四个整数');
        if(edge[0]===at)at=edge[2];else if(edge[2]===at)at=edge[0];else throw new Error('路径不连续');
        if(at<n)ids.push(at);
    }
    if(path.length&&at!==flow.destination_node)throw new Error('路径没有到达目的节点');
    return {timestamp:time*1000,ids,outage:!path.length,source:name(flow.source_node),target:name(flow.destination_node),
        fileName:'steps.jsonl',pairName:`${name(flow.source_node)} → ${name(flow.destination_node)}`,terminalPath:path};
}

function projectInstall(runs,override=''){
    if(!runs.length)throw new Error('没有找到可用实验');
    // 原模板跨方法叠加共用一幅星座，故要求相同的物理场景，避免错误叠加不同坐标。
    const signature=scenario=>JSON.stringify({c:scenario.constellation,s:scenario.stations,
        r:scenario.earth_rotation_rate,a:scenario.initial_greenwich_angle_deg});
    const expected=projectScenario?signature(projectScenario):signature(runs[0].scenario);
    for(const run of runs){
        if(signature(run.scenario)!==expected)throw new Error('星座或城市配置不同，请先清空已载入方法再加载');
        if(!run.frames.length)throw new Error('日志没有可回放记录');
        for(let i=0;i<run.frames.length;i++){
            const f=run.frames[i];
            if(!Number.isFinite(f.time)||f.time<0||(i&&f.time<=run.frames[i-1].time)||!Array.isArray(f.flows))throw new Error('日志时间或 flows/flows_after 无效');
        }
    }
    for(const [i,run] of runs.entries()){
        const id=override?(runs.length===1?override:`${override} · ${run.label}`):run.label;
        const flows=new Map();
        for(const f of run.frames)for(const task of f.flows){
            const fid=String(task.id),route=projectRoute(task,f.time,run.scenario);
            if(!flows.has(fid))flows.set(fid,{id:fid,label:`流 ${fid} · ${route.pairName}`,pairName:route.pairName,
                visible:true,color:FLOW_COLORS[flows.size%FLOW_COLORS.length],timeline:[],current:null});
            flows.get(fid).timeline.push(route);
        }
        const colorIndex=methodMap.size%FLOW_COLORS.length;
        methodMap.set(id,{id,label:id,flows,colorIndex,color:FLOW_COLORS[colorIndex],comparisonVisible:true,projectRun:run});
        activeMethodId=id;
    }
    projectActivate(runs[runs.length-1].scenario);
    flowMap=methodMap.get(activeMethodId).flows;
    const allFrames=Array.from(methodMap.values()).flatMap(m=>m.projectRun.frames);
    startTime=new Date(Math.min(...allFrames.map(f=>f.time))*1000);
    stopTime=new Date(Math.max(...allFrames.map(f=>f.time))*1000);currentTime=new Date(startTime);
    document.getElementById('inpStart').value=startTime.getTime()/1000;
    document.getElementById('inpStop').value=stopTime.getTime()/1000;
    document.getElementById('timeSlider').max=(stopTime-startTime)/1000;
    renderMethodControls();renderComparisonControls();updateFrame();updateConstellationCompatibility();
    document.getElementById('loadingStatus').textContent=`已载入 ${methodMap.size} 个方法；展示步末快照，已完成流不延续到后续快照。`;
}

updateCurrentRoutes = function(){
    const time=currentTime.getTime()/1000;
    for(const method of methodMap.values()){
        const frames=method.projectRun.frames;
        let lo=0,hi=frames.length-1,best=null;
        while(lo<=hi){const mid=(lo+hi)>>1;if(frames[mid].time<=time){best=frames[mid];lo=mid+1;}else hi=mid-1;}
        const tasks=new Map((best?.flows||[]).map(f=>[String(f.id),f]));
        for(const flow of method.flows.values()){
            const task=tasks.get(flow.id);flow.current=task?projectRoute(task,best.time,method.projectRun.scenario):null;
        }
    }
    renderFlowList();renderComparisonList();
};

loadRouteFiles = async function(fileList){
    const status=document.getElementById('loadingStatus');status.textContent='正在读取项目日志…';
    try{
        const groups=new Map();
        for(const file of Array.from(fileList)){
            if(!['config.json','steps.jsonl'].includes(file.name))continue;
            const path=(file.webkitRelativePath||file.name).replace(/\\/g,'/');
            const key=path.slice(0,path.lastIndexOf('/')+1);
            if(!groups.has(key))groups.set(key,{});groups.get(key)[file.name]=file;
        }
        const runs=[];
        for(const [key,files] of groups){
            if(!files['steps.jsonl'])continue;
            if(!files['config.json'])throw new Error(`${key} 缺少 config.json`);
            const config=JSON.parse((await files['config.json'].text()).replace(/^\uFEFF/,''));
            if(config.scenario?.kind!=='small_constellation'||!config.scenario.stations||!config.scenario.pairs)throw new Error('需要保存完整 scenario 的运行配置');
            const rows=(await files['steps.jsonl'].text()).replace(/^\uFEFF/,'').split(/\r?\n/).filter(s=>s.trim()).map(s=>JSON.parse(s));
            runs.push({scenario:config.scenario,label:`${config.policy??'运行'} · seed ${config.seed??'?'} · ${key||'本地'}`,
                frames:rows.map(row=>({...row,flows:row.flows_after??row.flows}))});
        }
        projectInstall(runs,document.getElementById('methodNameInput').value.trim());
    }catch(error){status.textContent=`载入失败：${error.message}`;}
    finally{document.getElementById('folderInput').value='';}
};

const originalClearLoadedMethods=clearLoadedMethods;
clearLoadedMethods=function(){originalClearLoadedMethods();projectScenario=null;};
// 沿用时间区中的空间与样式，仅把原来的 STK 预设替换为项目配置说明。
const presetSelect=document.getElementById('constellationSelect');
presetSelect.replaceChildren(new Option('从实验 config.json 自动读取','project'));presetSelect.disabled=true;
document.querySelector('label[for="inpStart"]').textContent='开始仿真秒';
document.querySelector('label[for="inpStop"]').textContent='结束仿真秒';
document.getElementById('inpStart').value='0';document.getElementById('inpStop').value='100';
const fieldSelect=document.createElement('select');fieldSelect.className='text-input';fieldSelect.style.marginTop='7px';
fieldSelect.setAttribute('aria-label','路径字段');fieldSelect.add(new Option('服务路径 service_path','service_path'));fieldSelect.add(new Option('目标路径 target_path（不代表已服务）','target_path'));
fieldSelect.onchange=()=>{projectPathField=fieldSelect.value;updateFrame();};
document.getElementById('loadingStatus').before(fieldSelect);
// 旧模板的地面站自定义 CSV 会改变配置身份；本项目展示应以运行配置为准。
document.getElementById('groundStationFileInput').disabled=true;
document.getElementById('groundStationStatus').textContent='城市及源宿对从 config.json 读取';
groundStations=[];prepareGroundStations(groundStations,false);renderGroundStationControls();
if(embeddedRuns.length)projectInstall(embeddedRuns);
else{startTime=new Date(0);stopTime=new Date(100000);currentTime=new Date(0);satellites=[];document.getElementById('constellationInfo').textContent='请载入项目实验目录';updateFrame();}
