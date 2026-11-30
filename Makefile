.PHONY : all clean fclean re debug debug-print ObjectStorage env
NO_DIR = --no-print-directory
MAKE := $(MAKE) $(NO_DIR)
# MAKE := $(MAKE) -j $(NO_DIR)
NAME = ObjectStorage

COMPOSE_FILE = ./compose.yml
PROJECT := objectstorage
COMPOSE := docker compose -f $(COMPOSE_FILE) -p $(PROJECT)
BUILT_IMAGES := object-api:local

all:
	@$(MAKE) $(NAME)

$(NAME): network env
	@$(MAKE) up

build: env
	@printf '$(INFO)==> Building images$(RESET)\n'
	@$(COMPOSE) build

network:
	@printf '$(INFO)==> Ensuring network $(NETWORK)$(RESET)\n'
	@docker network create --internal api-network || true
	@docker network create --internal monitoring-network || true

env:
	@printf '$(INFO)==> Generating .env and starting stack (start.sh)$(RESET)\n'
	@chmod +x ./setup_env.sh
	@./setup_env.sh --non-interactive

env-force:
	@chmod +x ./setup_env.sh
	@./setup_env.sh --non-interactive --force

up:
	@printf '$(INFO)==> Starting services$(RESET)\n'
	@$(COMPOSE) up -d

down:
	@printf '$(INFO)==> Stopping containers and removing network$(RESET)\n'
	@$(COMPOSE) down --remove-orphans
	@docker network rm $(NETWORK) 2>/dev/null || true

down-v:
	@printf '$(INFO)==> Stopping containers, removing volumes and network$(RESET)\n'
	@$(COMPOSE) down -v --remove-orphans
	@docker network rm $(NETWORK) 2>/dev/null || true

list:
	@docker ps --filter label=com.docker.compose.project=$(PROJECT)

save:
	docker run --rm -v objectstorage_object-storage-data:/volume_storage-data -v $(shell pwd):/backup ubuntu tar cvf /backup/backup_storage-data.tar /volume_storage-data
	docker run --rm -v objectstorage_object-storage-meta:/volume_storage-meta -v $(shell pwd):/backup ubuntu tar cvf /backup/backup_storage-meta.tar /volume_storage-meta
	docker run --rm -v objectstorage_object-db-data:/volume_db-data -v $(shell pwd):/backup ubuntu tar cvf /backup/backup_db-data.tar /volume_db-data

backup:
	docker run --rm -v objectstorage_object-storage-data:/volume_storage-data -v $(shell pwd):/backup ubuntu tar xvf /backup/backup_storage-data.tar -C .
	docker run --rm -v objectstorage_object-storage-meta:/volume_storage-meta -v $(shell pwd):/backup ubuntu tar xvf /backup/backup_storage-meta.tar -C .
	docker run --rm -v objectstorage_object-db-data:/volume_db-data -v $(shell pwd):/backup ubuntu tar xvf /backup/backup_db-data.tar -C .

open:
	mkdir -p backup_storage-data && tar -xf backup_storage-data.tar -C backup_storage-data
	mkdir -p backup_storage-meta && tar -xf backup_storage-meta.tar -C backup_storage-meta
	mkdir -p backup_db-data && tar -xf backup_db-data.tar -C backup_db-data

status:
	docker ps

status-all:
	docker ps -a

stop:
	@$(COMPOSE) stop

stop-all:
	docker stop $(shell docker ps -q)

clean: down
	@printf '$(INFO)==> Removing image $(IMAGE)$(RESET)\n'
	@docker rmi $(IMAGE) 2>/dev/null || true

clean-all: down-v
	@printf '$(INFO)==> Removing image $(IMAGE)$(RESET)\n'
	@docker rmi $(IMAGE) 2>/dev/null || true

clean-all-volumes:
	@docker volume ls -q --filter label=com.docker.compose.project=$(PROJECT) | xargs -r docker volume rm || true

reset:
	@$(MAKE) stop-all || true
	@$(MAKE) clean-all  || true
	@$(MAKE) clean-all-volumes || true
	@$(MAKE) rm-volumes

fclean:
	@$(MAKE) clean-all

re:
	@$(MAKE) fclean
	@$(MAKE) all

debug-print:
	@ls -Al -R --color=auto --ignore=.git
