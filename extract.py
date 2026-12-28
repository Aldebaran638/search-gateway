"""Public-document policy and provider payloads. No origin requests here."""
import ipaddress
import re
import socket
from urllib.parse import parse_qsl, urlsplit, unquote

PROVIDERS = ('tavily', 'exa')


def public_url(value):
    if not isinstance(value, str) or len(value)>4096 or re.search(r'[\s\\\x00-\x1f\x7f]', value):
        raise ValueError
    u = urlsplit(value)
    host = u.hostname or ''
    if u.scheme not in ('https','http') or u.username is not None or u.fragment:
        raise ValueError
    if u.port not in (None, 443 if u.scheme=='https' else 80):
        raise ValueError
    if not re.fullmatch(r'(?:[a-z0-9-]+\.)+[a-z]{2,63}',host) or host.endswith(('.local','.internal','.localhost','.lan','.home','.arpa','.onion')):
        raise ValueError
    if re.search(r'(?i)(?:token|secret|signature|password|passwd|credential|session|authorization|api[-_]?key|bearer|/private/)',unquote(u.path)):
        raise ValueError
    # Only allow common public document parameters, never forward signed links.
    for name,val in parse_qsl(u.query,keep_blank_values=True,strict_parsing=True):
        if name not in ('id','v','page','lang','version','p') or not re.fullmatch('[a-zA-Z0-9_.-]{1,64}',val):
            raise ValueError
    try:
        addresses = socket.getaddrinfo(host,None,type=socket.SOCK_STREAM)
    except OSError as exc:
        raise ValueError from exc
    if not addresses: raise ValueError
    for addr in addresses:
        ip = ipaddress.ip_address(addr[4][0])
        if not ip.is_global or ip.is_multicast or ip.is_reserved or getattr(ip,'ipv4_mapped',None):
            raise ValueError
    return value


def payload(name,url):
    if name=='tavily':
        return 'https://api.tavily.com/extract',{'urls':[url],'format':'markdown'}
    return 'https://api.exa.ai/contents',{'urls':[url],'text':True}


def markdown(name,body):
    rows = body.get('results') if isinstance(body,dict) else None
    if not isinstance(rows,list) or not rows or not isinstance(rows[0],dict): return None
    text = rows[0].get('raw_content' if name=='tavily' else 'text')
    if isinstance(text,str) and text.strip(): return text.strip()[:120000]
    return None
