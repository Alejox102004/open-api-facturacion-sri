# Indicaciones para agentes (y personas) que trabajan en este repo

InventarialPro tiene tres repos: backend Laravel (`backend-facturacion-inventario`), frontend React/Vite (`frontend-facturacion-inv`) y microservicio SRI NestJS (`open-api-facturacion-sri`). Producción corre la rama `main` de los tres.

## Antes de desplegar a producción

Lee la guía completa: https://github.com/Alejox102004/backend-facturacion-inventario/blob/main/docs/DESPLIEGUE-PRODUCCION.md (repo backend, docs/DESPLIEGUE-PRODUCCION.md)

Lo esencial:

- **Nunca compiles el frontend en el servidor** (`npm ci` / `vite build`). Tiene 2 GB de RAM sin swap y se cuelga entero: web, API y SSH. Compila en tu máquina con el `.env.production` del servidor y sube solo `dist`.
- Haz el respaldo (`pg_dump`, `.env`, `dist`, commits) en `~/respaldos/` antes de tocar nada.
- Prueba las migraciones que tocan datos primero en una copia restaurada de la base.
- Orden: microservicio → backend (`artisan down`, migrate, cachés con `sudo -u www-data`, reiniciar fpm y supervisor, `artisan up`) → frontend.
- El servidor queda siempre en `main`. Los cambios entran por PR.

## Antes de trabajar

- Haz `git fetch` y une `main` a tu rama: otros desarrolladores suben arreglos a `main` con frecuencia.
- Antes de cambiar reglas tributarias del SRI, busca y cita fuentes oficiales (sri.gob.ec, normativa vigente).
