import ctypes as c,os,sys,time,struct,json,threading
k=c.WinDLL('kernel32',use_last_error=True)
ptr=c.c_void_p
k.CreateJobObjectW.restype=k.OpenProcess.restype=ptr
def check(ok):
 if not ok: raise c.WinError(c.get_last_error())
j=ptr(k.CreateJobObjectW(None,None))
check(j)
b=c.create_string_buffer(144)
struct.pack_into('I',b,16,512)
struct.pack_into('Q',b,120,512*1024**2)
check(k.SetInformationJobObject(j,9,b,144))
cpu=(c.c_uint32*2)(5,round(5000/os.cpu_count()))
check(k.SetInformationJobObject(j,15,cpu,8))
ps=[]
for pid in sys.argv[1:]:
 p=ptr(k.OpenProcess(0x511,0,int(pid)))
 check(p)
 check(k.AssignProcessToJobObject(j,p))
 ps.append(p)
stop=threading.Event()
threading.Thread(target=lambda:(sys.stdin.read(),stop.set()),daemon=True).start()
a=c.create_string_buffer(48)
def sample():
 rss=0
 for p in ps:
  m=c.create_string_buffer(80)
  check(k.K32GetProcessMemoryInfo(p,m,80))
  rss+=struct.unpack_from('Q',m,16)[0]
 check(k.QueryInformationJobObject(j,1,a,48,None))
 return round(rss/1048576,1),sum(struct.unpack_from('qq',a))/1e7
idle,start=sample()
peak=idle
t=time.monotonic()
print('ready',flush=True)
while True:
 rss,used=sample()
 peak=max(peak,rss)
 if stop.wait(.025):break
check(k.QueryInformationJobObject(j,9,b,144,None))
print(json.dumps(dict(idleRSS=idle,peakRSS=peak,peakCommit=round(struct.unpack_from('Q',b,136)[0]/1048576,1),cpuPct=round(200*(used-start)/(time.monotonic()-t),1))))
