# Despliegue

[English](README.md)

`compose.yaml` ejecuta el servidor de It's Hosted y su pasarela Caddy. Hasta que exista el instalador (hito 2),
construye tú la imagen del servidor y define `ITS_HOSTED_SERVER_IMAGE`.

```sh
docker compose -f deploy/compose.yaml up -d
```

## Direcciones privadas

Cada app recibe un puerto privado que no cambia entre despliegues. Solo se publica en `ITS_HOSTED_PRIVATE_BIND`.
Abre `http://<ITS_HOSTED_PRIVATE_BIND>:<puerto>/` desde un equipo que llegue a esa dirección. No hacen falta DNS ni
certificados.

## Ajustes

Defínelos en el entorno o en un archivo de entorno junto a `compose.yaml`. Todos tienen un valor por defecto.

| Variable | Por defecto | Significado |
|---|---|---|
| `ITS_HOSTED_PRIVATE_BIND` | `127.0.0.1` | Dirección donde se publican los puertos privados. Suele ser una dirección IPv4 LAN o de Tailscale del servidor. Se rechazan `0.0.0.0` y `::`. |
| `ITS_HOSTED_PRIVATE_PORTS` | `20000-20099` | Rango de puertos privados, como mucho 1000. Cambiarlo obliga a reiniciar la pasarela y el servidor. Al arrancar, las apps fuera del nuevo rango pasan a puertos libres dentro de él; si no hay suficientes, el servidor no arranca y no mueve ninguna. |
| `ITS_HOSTED_API_PORT` | `8470` | Puerto de la API en `127.0.0.1` del servidor. |
| `ITS_HOSTED_EDGE_SUBNET` | `10.237.10.0/24` | Subred de la red `edge` (escuchas publicadas de la pasarela). |
| `ITS_HOSTED_CONTROL_SUBNET` | `10.237.11.0/24` | Subred de la red `control` (servidor y escucha de sondeos). |
| `ITS_HOSTED_GATEWAY_EDGE_ADDRESS` | `10.237.10.2` | Dirección de la pasarela en `edge`. Debe estar dentro de la subred edge. Se rechazan `0.0.0.0` y `::`. |
| `ITS_HOSTED_GATEWAY_CONTROL_ADDRESS` | `10.237.11.2` | Dirección de la pasarela en `control`. Debe estar dentro de la subred control. Se rechazan `0.0.0.0` y `::`. |
| `ITS_HOSTED_SERVER_IMAGE` | `its-hosted/server:dev` | Imagen del servidor. |

Cambia las subredes solo si chocan con una red que ya usas.

## Cómo se aísla la pasarela

- La pasarela enlaza sus escuchas a sus propias direcciones en `edge` y `control`, nunca a todas las interfaces. Se une a
  la red de cada versión para llegar a sus servicios, pero ahí no escucha nada. Así, una app no puede llegar a otra
  app, a la escucha de sondeos ni al servidor a través de la pasarela.
- Su API de administración es un socket Unix en un volumen que solo montan el servidor y la pasarela.
- El servidor carga la configuración completa de la pasarela al arrancar y la comprueba cada 10 segundos. Si la
  pasarela se reinicia vacía, el servidor vuelve a cargar las rutas de todas las apps en marcha. Si el contenedor de la
  pasarela se vuelve a crear, por ejemplo tras cambiar `ITS_HOSTED_PRIVATE_PORTS`, antes lo une de nuevo a las redes de
  esas versiones.
- El registro de la pasarela omite las peticiones fallidas y los errores del proxy, porque sus direcciones y cabeceras
  pueden llevar secretos.
- Cuando `ITS_HOSTED_PRIVATE_BIND` es una dirección LAN o de Tailscale, las apps también podrían llegar a ella. Docker
  pasa su tráfico por su NAT, así que llega a la pasarela desde la dirección propia de la red `edge`. La pasarela
  cierra sin respuesta toda conexión que venga de la subred edge, mientras que los equipos de la LAN o de la tailnet
  conservan su dirección y reciben respuesta. Con una dirección IPv6, Docker reenviaría a todos los clientes desde esa
  dirección y no se serviría nada: el servidor no arranca con una dirección IPv6 distinta de `::1`. Usa una dirección
  IPv4.
